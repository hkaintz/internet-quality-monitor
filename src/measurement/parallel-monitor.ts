import { randomUUID } from "node:crypto";
import { validateInput } from "../config.js";
import type { Config } from "../types.js";
import { InterfaceDiscovery, interfaceName } from "./interface-path.js";
import { acquireMeasurementLock } from "./lock.js";
import { LatencyMonitor } from "./monitor.js";
import { monitorConfig } from "./monitor-types.js";

const maxInterfaces = 4;
const targets = (config: Config) => config.ping.targets.map(target => target.host);

export class ParallelMonitor {
  groupId: string | null = null;
  private sessions = new Map<string, LatencyMonitor>();
  private preparing: { controller: AbortController; finished: Promise<void> } | null = null;
  private release?: () => Promise<void>;
  private releasing?: Promise<void>;
  private listeners = new Set<() => void>();
  private shuttingDown = false;

  constructor(
    private discovery = new InterfaceDiscovery(),
    private lock = acquireMeasurementLock,
    private createMonitor = (detect: ConstructorParameters<typeof LatencyMonitor>[1]) =>
      new LatencyMonitor(undefined, detect, undefined, async () => async () => {}, 4000, 15),
  ) {}

  get active() {
    return !!this.preparing || !!this.releasing ||
      [...this.sessions.values()].some(session => session.active);
  }

  status() {
    return {
      groupId: this.groupId,
      active: this.active,
      preparing: !!this.preparing,
      sessions: [...this.sessions.values()].map(({ result, active }) => ({
        id: result!.metadata.id,
        interface: result!.parallel!.interface,
        active,
      })),
    };
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit() {
    for (const listener of this.listeners) listener();
  }

  private async releaseIfIdle() {
    if (!this.release || this.active) return;
    const release = this.release;
    this.release = undefined;
    this.releasing = release();
    try {
      await this.releasing;
    } finally {
      this.releasing = undefined;
      this.emit();
    }
  }

  list(config: Config, signal?: AbortSignal) {
    return this.discovery.list(targets(config), signal);
  }

  async start(body: unknown, config: Config) {
    if (this.shuttingDown || this.preparing || this.releasing)
      throw new Error("Wait for the current parallel monitoring operation.");
    if (!Array.isArray(body) || !body.length || body.length > maxInterfaces)
      throw new Error("Choose one to four parallel monitoring sessions.");
    const entries = body.map(value => {
      const input = validateInput(value);
      const name: unknown = value.interface;
      if (!interfaceName(name)) throw new Error("Choose a valid macOS interface.");
      return { input, name, monitor: monitorConfig(value.monitor) };
    });
    const continuing = this.active;
    const reserved = continuing ? [...this.sessions.values()]
      .filter(session => session.active)
      .map(session => session.result!.parallel!.interface) : [];
    const interfaces = [...reserved, ...entries.map(entry => entry.name)];
    if (interfaces.length > maxInterfaces || new Set(interfaces).size !== interfaces.length)
      throw new Error("Use at most four distinct interfaces, with one active session per interface.");
    if (continuing && this.sessions.size + entries.length > 16)
      throw new Error("This comparison already contains too many sessions. Stop it to start a new comparison.");
    const controller = new AbortController();
    let finish!: () => void;
    const finished = new Promise<void>(resolve => { finish = resolve; });
    this.preparing = { controller, finished };
    this.emit();
    try {
      if (!this.release) this.release = await this.lock();
      controller.signal.throwIfAborted();
      const hosts = targets(config);
      const prepared = await Promise.allSettled(entries.map(async entry => {
        const path = await this.discovery.check(entry.name, hosts, controller.signal);
        if (!path.verified)
          throw new Error(`${entry.name} has no verified interface-scoped IPv4 route.`);
        const expected = config.providers[entry.input.provider].expectedSsids;
        if (path.ssid && expected.length && !expected.includes(path.ssid) &&
          !entry.input.confirmSsidMismatch)
          throw new Error(`${entry.name} Wi-Fi SSID differs from the selected provider. Confirm the assignment explicitly.`);
        return { ...entry, path };
      }));
      controller.signal.throwIfAborted();
      const ready = prepared.map(result => {
        if (result.status === "rejected") throw result.reason;
        return result.value;
      });
      if (!continuing) {
        this.sessions.clear();
        this.groupId = randomUUID();
      }
      // All paths have been validated before the first probe launches.
      for (const entry of ready) {
        let initial = true;
        const session = this.createMonitor((_manager, signal) => {
          if (initial) {
            initial = false;
            return Promise.resolve(entry.path);
          }
          return this.discovery.check(entry.name, hosts, signal);
        });
        session.start(entry.input, entry.monitor, config, {
          interface: entry.name, groupId: this.groupId!, binding: "macos-ping-b",
        });
        this.sessions.set(session.result!.metadata.id, session);
        session.subscribe(() => {
          if (!session.active) {
            void this.releaseIfIdle();
            this.emit();
          }
        });
      }
    } finally {
      this.preparing = null;
      try {
        await this.releaseIfIdle();
        this.emit();
      } finally {
        finish();
      }
    }
    return this.status();
  }

  session(id: unknown) {
    if (typeof id !== "string" || !this.sessions.has(id))
      throw new Error("Parallel monitoring session not found.");
    return this.sessions.get(id)!;
  }

  async stopAll(reason: "stopped" | "interrupted" = "stopped") {
    if (reason === "interrupted") this.shuttingDown = true;
    const pending = this.preparing;
    pending?.controller.abort();
    await Promise.all([
      pending?.finished,
      ...[...this.sessions.values()].map(session => session.stop(reason)),
    ]);
    await this.releaseIfIdle();
    await this.releasing;
    return this.status();
  }

  snapshots() {
    return [...this.sessions.values()].flatMap(session => {
      const result = session.comparisonSnapshot();
      return result ? [result] : [];
    });
  }
}
