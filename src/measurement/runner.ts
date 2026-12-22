import { randomUUID } from "node:crypto";
import { acquireMeasurementLock } from "./lock.js";
import type {
  Config,
  MeasurementInput,
  Result,
  Progress,
  PhaseId,
  NetworkInfo,
  PingResult,
} from "../types.js";
import { validateInput } from "../config.js";
import { ProcessManager, abortableDelay, CommandError } from "./process.js";
import { detectNetwork, networkChanged } from "./network-info.js";
import { checkTools, ooklaSetup } from "./tools.js";
import { ping, pingClock, elapsedSeconds } from "./ping.js";
import { parseOokla, parseOoklaProgress } from "./speedtest.js";
import { parseNetworkQuality } from "./network-quality.js";
import { MeasurementStore, schemaVersion } from "../history/store.js";
import { compare } from "./statistics.js";
export class MeasurementRunner {
  result: Result | null = null;
  private controller: AbortController | null = null;
  private listeners = new Set<(progress: Progress) => void>();
  constructor(
    public manager = new ProcessManager(),
    private detect = detectNetwork,
    private tools = checkTools,
    private acquireLock = acquireMeasurementLock,
    private persist = async (result: Result, config: Config) => {
      const [outcome] = await new MeasurementStore(config).save([result]);
      if (outcome?.status === "conflict")
        throw new Error("Measurement ID conflicts with stored data.");
    },
  ) {}
  get running() {
    return this.controller !== null;
  }
  subscribe(listener: (progress: Progress) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private emit(live?: Progress["live"]) {
    if (this.result)
      for (const listener of this.listeners)
        listener({ result: this.result, live });
  }
  cancel() {
    this.controller?.abort();
  }
  waitForCompletion() {
    if (!this.running) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const unsubscribe = this.subscribe(() => {
        if (!this.running) {
          unsubscribe();
          resolve();
        }
      });
    });
  }
  async shutdown() {
    const finished = this.waitForCompletion();
    this.cancel();
    await finished;
  }
  start(
    input: MeasurementInput,
    config: Config,
    batch?: { expectedSsid: string },
  ): Result {
    if (this.running) throw new Error("A measurement is already running.");
    const selected = validateInput(input),
      c = structuredClone(config);
    if (!c.speedtest.serverId)
      throw new Error(
        "Select and save one Ookla server ID before starting a comparable measurement.",
      );
    this.controller = new AbortController();
    this.result = {
      measurementType: "quality-test",
      schemaVersion,
      pingTimingVersion: 2,
      metadata: {
        id: randomUUID(),
        startedAt: new Date().toISOString(),
        endedAt: null,
        durationSeconds: null,
        provider: selected.provider,
        tariffDownloadMbps: selected.downloadMbps,
        tariffUploadMbps: selected.uploadMbps,
        macOSVersion: null,
        tools: {},
        methodology: c,
      },
      network: null,
      networkChecks: [],
      idlePing: [],
      ookla: null,
      loadedPing: [],
      comparisons: [],
      networkQuality: null,
      rawTools: {},
      warnings: [
        "Loaded ping covers the full Ookla process interval, including setup and finalization; download/upload ping phases are not inferred.",
        "Apple chooses its own endpoint; its latency and RPM are not directly interchangeable with ICMP or Ookla latency.",
        "Identical interfaces and gateways cannot guarantee the provider has not changed.",
      ],
      errors: [],
      validity: { valid: false, status: "running", reasons: [] },
      phases: (
        [
          { id: "idle", label: "Idle ping measurements" },
          { id: "speedtest", label: "Ookla Speedtest + loaded ping" },
          { id: "cooldown", label: "Cooldown" },
          { id: "networkQuality", label: "Apple networkQuality" },
          { id: "prepare", label: "Result preparation" },
        ] as const
      ).map((p) => ({
        ...p,
        status: "pending",
        startedAt: null,
        endedAt: null,
      })),
    };
    this.emit();
    void this.execute(selected, c, this.controller.signal, batch);
    return this.result;
  }
  private async execute(
    input: MeasurementInput,
    c: Config,
    signal: AbortSignal,
    batch?: { expectedSsid: string },
  ) {
    const r = this.result!;
    const rawTools = r.rawTools!;
    let release: (() => Promise<void>) | undefined;
    let current: PhaseId | null = null;
    let invalid = false;
    const check = async (phase: string) => {
      // The slower signal report is metadata captured before testing. Route,
      // interface and SSID checks still run around every phase.
      const network = await this.detect(
        this.manager,
        signal,
        r.network === null,
      );
      r.networkChecks.push({ phase, at: new Date().toISOString(), network });
      if (!r.network) r.network = network;
      if (
        batch &&
        (network.connectionType !== "Wi-Fi" ||
          network.ssid !== batch.expectedSsid)
      ) {
        invalid = true;
        throw new Error(
          `Required Wi-Fi ${batch.expectedSsid} could not be verified at ${phase}.`,
        );
      }
      if (networkChanged(r.network, network)) {
        invalid = true;
        r.validity.reasons.push(`Network changed at ${phase}.`);
        throw new Error(
          `Active interface, gateway or SSID changed at ${phase}.`,
        );
      }
      if (!network.interface || !network.gateway)
        throw new Error("No default network connection is available.");
      for (const warning of network.warnings)
        if (!r.warnings.includes(warning)) r.warnings.push(warning);
      return network;
    };
    const phase = async (id: PhaseId, work: () => Promise<void>) => {
      current = id;
      const state = r.phases.find((p) => p.id === id)!;
      state.status = "running";
      state.startedAt = new Date().toISOString();
      this.emit();
      await check(`before ${id}`);
      await work();
      await check(`after ${id}`);
      state.status = "completed";
      state.endedAt = new Date().toISOString();
      this.emit();
      current = null;
    };
    try {
      // The batch holds the cross-process lock through switching and all measurements.
      if (!batch) release = await this.acquireLock();
      if (signal.aborted) throw new Error("Measurement cancelled");
      const tools = await this.tools(this.manager, signal);
      r.metadata.tools = tools.versions;
      r.metadata.macOSVersion = tools.versions.macOS ?? null;
      if (!tools.ready) throw new Error(tools.issues.join("\n"));
      const network = await check("preflight");
      const expected = c.providers[input.provider].expectedSsids;
      if (network.ssid && expected.length && !expected.includes(network.ssid)) {
        r.warnings.push(
          `SSID ${network.ssid} differs from the configured ${input.provider} networks.`,
        );
        if (!input.confirmSsidMismatch)
          throw new Error(
            "SSID mismatch. Refresh network information and explicitly confirm the warning before starting.",
          );
      }
      const targets = [
        { id: "router" as const, host: network.gateway! },
        ...c.ping.targets,
      ];
      const collect = async (
        mode: "idle" | "loaded",
        duration: number,
        load?: Parameters<typeof ping>[6],
        origin = pingClock(),
      ) => {
        const store = mode === "idle" ? r.idlePing : r.loadedPing;
        const update = (value: PingResult) => {
          const index = store.findIndex((p) => p.id === value.id);
          if (index >= 0) store[index] = value;
          else store.push(value);
          this.emit({ target: value.id, mode, stats: value.stats });
        };
        // allSettled ensures every child exits before advancing or preparing results.
        const outcomes = await Promise.allSettled(
          targets.map((t) =>
            ping(
              this.manager,
              t,
              c.ping,
              duration,
              signal,
              update,
              load,
              origin,
            ).then(update),
          ),
        );
        const failed = outcomes.find(
          (x): x is PromiseRejectedResult => x.status === "rejected",
        );
        if (failed) throw failed.reason;
        for (const p of store) {
          r.warnings.push(...p.warnings);
          if (!p.stats.sent)
            throw new Error(`${p.id}: no ping packets were recorded.`);
          if (p.stats.received === 0)
            r.warnings.push(
              `${mode} ${p.id}: no ICMP replies; the target may filter ICMP.`,
            );
        }
      };
      await phase("idle", () => collect("idle", c.ping.idleDurationSeconds));
      await phase("speedtest", async () => {
        const stop = new AbortController();
        const origin = pingClock();
        const window = { start: 0, end: null as number | null };
        const closeWindow = () => {
          window.end ??= elapsedSeconds(origin);
          stop.abort();
        };
        const loaded = collect(
          "loaded",
          c.speedtest.timeoutSeconds,
          { stopped: stop.signal, window },
          origin,
        ).then(
          () => null,
          (error) => error,
        );
        try {
          window.start = elapsedSeconds(origin);
          const output = await this.manager.run(
            "speedtest",
            [
              `--server-id=${c.speedtest.serverId}`,
              "--format=json",
              "--progress=yes",
              "--progress-update-interval=1000",
            ],
            {
              signal,
              timeoutMs: c.speedtest.timeoutSeconds * 1000,
              onExit: closeWindow,
              onLine: (line) => {
                const live = parseOoklaProgress(line);
                if (live) this.emit(live);
              },
            },
          );
          rawTools.ookla = output.stdout;
          try {
            r.ookla = parseOokla(
              output.stdout,
              c.speedtest.serverId!,
              output.durationSeconds,
            );
          } catch (e) {
            if (String(e).includes("server mismatch")) invalid = true;
            throw e;
          }
        } catch (e) {
          if (e instanceof CommandError) rawTools.ookla = e.output;
          throw new Error(
            `${e instanceof Error ? e.message : e}\n${ooklaSetup}`,
          );
        } finally {
          closeWindow();
          const loadedError = await loaded;
          if (loadedError) throw loadedError;
        }
      });
      r.comparisons = compare(r.idlePing, r.loadedPing);
      await phase("cooldown", () =>
        abortableDelay(c.cooldownSeconds * 1000, signal),
      );
      await phase("networkQuality", async () => {
        try {
          const output = await this.manager.run(
            "/usr/bin/networkQuality",
            ["-c"],
            { signal, timeoutMs: c.networkQuality.timeoutSeconds * 1000 },
          );
          rawTools.networkQuality = output.stdout;
          r.networkQuality = parseNetworkQuality(
            output.stdout,
            output.durationSeconds,
          );
          if (!r.networkQuality.endpoint)
            r.warnings.push(
              "networkQuality did not report its actual endpoint.",
            );
          if (!r.networkQuality.classification)
            r.warnings.push(
              "This networkQuality JSON does not expose a responsiveness classification; it remains unavailable.",
            );
          if (r.networkQuality.downloadAccuracy === null)
            r.warnings.push(
              "networkQuality accuracy indicators are unavailable in this JSON version.",
            );
          const raw = r.networkQuality.raw as { interface_name?: string };
          if (raw.interface_name && raw.interface_name !== network.interface) {
            invalid = true;
            throw new Error("networkQuality used a different interface.");
          }
        } catch (e) {
          if (e instanceof CommandError) rawTools.networkQuality = e.output;
          throw e;
        }
      });
      await phase("prepare", async () => {
        r.comparisons = compare(r.idlePing, r.loadedPing);
      });
      r.validity = { valid: true, status: "successful", reasons: [] };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      r.errors.push(message);
      r.validity = {
        valid: false,
        status: signal.aborted
          ? "cancelled"
          : invalid
            ? "invalid"
            : r.ookla
              ? "incomplete"
              : "failed",
        reasons: [...r.validity.reasons, message],
      };
      for (const p of r.phases)
        if (p.id === current) {
          p.status = signal.aborted ? "cancelled" : "failed";
          p.endedAt = new Date().toISOString();
        }
      this.manager.stopAll();
    } finally {
      for (const p of r.phases)
        if (p.status === "pending") p.status = "cancelled";
      r.metadata.endedAt = new Date().toISOString();
      r.metadata.durationSeconds =
        (Date.parse(r.metadata.endedAt) - Date.parse(r.metadata.startedAt)) /
        1000;
      r.warnings = [...new Set(r.warnings)];
      try {
        await this.persist(r, c);
      } catch (error) {
        r.warnings.push(
          `Measurement could not be saved: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      await release?.();
      this.controller = null;
      this.emit();
    }
  }
}
