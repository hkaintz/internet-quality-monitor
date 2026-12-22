import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type {
  Config,
  MeasurementInput,
  NetworkInfo,
  TargetId,
} from "../types.js";
import { acquireMeasurementLock } from "./lock.js";
import { detectNetwork, networkChanged } from "./network-info.js";
import { abortableDelay, ProcessManager } from "./process.js";
import { elapsedSeconds, monitorProbe, pingClock, timestamp } from "./ping.js";
import {
  activities,
  issueCategories,
  type Activity,
  type ConnectionIssue,
  type IssueCategory,
  type LatencyMonitorResult,
  type MonitorConfig,
  type MonitorSegment,
} from "./monitor-types.js";
import { assessSegment, monitorStatistics, perHour } from "./monitor-stats.js";
import { coverageOf } from "./monitor-coverage.js";
import { availabilityOf } from "./monitor-outages.js";
import type { InterfacePath } from "./interface-path.js";
import { monitorView } from "./monitor-view.js";
import { MeasurementStore } from "../history/store.js";

type Probe = {
  stop: (reason: MonitorSegment["endReason"]) => void;
  work: Promise<void>;
  snapshot: (includeRaw?: boolean) => MonitorSegment;
};
type End = NonNullable<LatencyMonitorResult["termination"]>;
export class LatencyMonitor {
  result: LatencyMonitorResult | null = null;
  private clock = pingClock();
  private checks?: AbortController;
  private processes = new Map<TargetId, Probe>();
  private tasks = new Set<Promise<void>>();
  private targets = new Map<TargetId, string>();
  private retries = new Map<TargetId, NodeJS.Timeout>();
  private shortFailures = new Map<TargetId, number>();
  private task: Promise<void> | null = null;
  private end: { reason: End; seconds: number } | null = null;
  private listeners = new Set<() => void>();
  private views = new Map<number, ReturnType<typeof monitorView>>();
  private aggregateAt = -Infinity;
  private aggregates: LatencyMonitorResult["statistics"] = {};
  private availability?: LatencyMonitorResult["availability"];
  private viewSnapshot: LatencyMonitorResult | null = null;

  constructor(
    private manager = new ProcessManager(),
    private detect = detectNetwork,
    private probe = monitorProbe,
    private lock = acquireMeasurementLock,
    private refreshMs = 4000,
    private networkCheckSeconds = 30,
  ) {}

  get active() {
    return this.task !== null;
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private emit() {
    this.views.clear();
    this.viewSnapshot = null;
    for (const listener of this.listeners) listener();
  }
  private now() {
    const seconds = elapsedSeconds(this.clock);
    return { seconds, at: timestamp(this.clock, seconds) };
  }
  private snapshot(includePending = false): LatencyMonitorResult | null {
    if (!this.result) return null;
    if (!this.active && this.result.termination) return this.result;
    const elapsed = this.end?.seconds ?? elapsedSeconds(this.clock);
    const segments = [
      ...this.result.segments,
      ...[...this.processes.values()].map((probe) =>
        probe.snapshot(includePending),
      ),
    ].map((segment) => {
      const samples = assessSegment(segment, this.result!);
      return {
        ...segment,
        samples: includePending
          ? samples
          : samples.filter((s) => s.monitorExclusion !== "pending-at-stop"),
      };
    });
    const interval = this.result.monitor.intervalSeconds;
    if (
      includePending ||
      elapsed - this.aggregateAt >= 15 ||
      segments.some(
        (segment) =>
          segment.samples.length && !this.aggregates[segment.id]?.sent,
      )
    ) {
      this.aggregates = monitorStatistics(segments, interval, elapsed);
      if (this.result.parallel)
        this.availability = availabilityOf(
          segments, interval, elapsed, !this.end,
          (this.result.metadata.methodology?.ping.responseTimeoutMs ?? 2000) / 1000,
        );
      this.aggregateAt = elapsed;
    }
    return {
      ...this.result,
      segments,
      ...(this.availability && { availability: this.availability }),
      ...(includePending &&
        coverageOf(segments, this.result.events, elapsed, interval)),
      metadata: { ...this.result.metadata, durationSeconds: elapsed },
      statistics: this.aggregates,
      issueCount: this.result.issues.length,
      issuesPerHour: perHour(this.result.issues.length, elapsed),
    };
  }
  view(range: number) {
    if (!this.views.has(range)) {
      const snapshot = (this.viewSnapshot ??= this.snapshot());
      if (!snapshot) return null;
      this.views.set(range, monitorView(snapshot, range));
    }
    return this.views.get(range)!;
  }
  comparisonSnapshot() {
    return (this.viewSnapshot ??= this.snapshot());
  }
  private requireActive() {
    if (!this.active || !this.result || this.end)
      throw new Error("No active latency monitoring session.");
    return this.result;
  }
  changeActivity(activity: Activity) {
    const r = this.requireActive();
    if (!activities.includes(activity)) throw new Error("Unknown activity.");
    if (
      activity !==
      (r.activityChanges.at(-1)?.activity ?? r.monitor.initialActivity)
    ) {
      r.activityChanges.push({ ...this.now(), activity });
      this.emit();
    }
  }
  markIssue() {
    const r = this.requireActive();
    const issue: ConnectionIssue = {
      ...this.now(),
      id: randomUUID(),
      category: "General connection issue",
      note: "",
      activity: r.activityChanges.at(-1)?.activity ?? r.monitor.initialActivity,
    };
    r.issues.push(issue);
    this.emit();
    return issue;
  }
  editIssue(id: string, category: IssueCategory, note: string) {
    const r = this.requireActive();
    const issue = r.issues.find((item) => item.id === id);
    updateIssue(issue, category, note);
    this.emit();
  }
  currentForIssue(id: string) {
    const r = this.snapshot();
    return r?.metadata.id === id ? r : null;
  }

  start(
    input: MeasurementInput,
    monitor: MonitorConfig,
    config: Config,
    parallel?: LatencyMonitorResult["parallel"],
  ) {
    if (this.active)
      throw new Error("A latency monitoring session is already running.");
    this.clock = pingClock();
    this.end = null;
    this.aggregateAt = -Infinity;
    this.targets.clear();
    this.shortFailures.clear();
    this.aggregates = {};
    this.availability = undefined;
    this.checks = new AbortController();
    this.result = {
      measurementType: "latency-monitor",
      schemaVersion: 2,
      pingTimingVersion: 2,
      monitoringMethodologyVersion: parallel ? 3 : 2,
      ...(parallel && { parallel }),
      metadata: {
        id: randomUUID(),
        startedAt: timestamp(this.clock, 0),
        endedAt: null,
        durationSeconds: 0,
        provider: input.provider,
        tariffDownloadMbps: input.downloadMbps,
        tariffUploadMbps: input.uploadMbps,
        macOSVersion: null,
        tools: { ping: "native macOS ping" },
        methodology: structuredClone(config),
      },
      network: null,
      networkChecks: [],
      warnings: [],
      errors: [],
      monitor,
      validity: { valid: false, status: "running", reasons: [] },
      activityChanges: [],
      issues: [],
      events: [],
      networkPeriods: [],
      segments: [],
      statistics: {},
      issueCount: 0,
      issuesPerHour: null,
      termination: null,
    };
    this.task = this.run(config, input);
    this.emit();
  }
  stop(reason: "stopped" | "cancelled" | "interrupted" = "stopped") {
    if (this.active && !this.end) {
      this.end = { reason, seconds: elapsedSeconds(this.clock) };
      this.checks?.abort();
    }
    return this.task ?? Promise.resolve();
  }

  private launch(id: TargetId, host: string, config: Config) {
    const r = this.result!;
    if (this.end || this.processes.has(id) || this.retries.has(id)) return;
    const controller = new AbortController();
    const segmentId = randomUUID();
    let processError: string | null = null;
    let endReason: MonitorSegment["endReason"];
    const previous = r.segments.findLast((segment) => segment.id === id);
    if (previous)
      r.events.push({
        ...this.now(),
        kind: "process-restart",
        sinceSeconds: previous.endedSeconds,
        details: `${id}: probe process restarted.`,
      });
    const probe = this.probe(
      this.manager,
      { id, host, ...(r.parallel && { interface: r.parallel.interface }) },
      r.monitor.intervalSeconds,
      config.ping.responseTimeoutMs,
      this.clock,
      controller.signal,
      (detail) => {
        if (processError) return;
        processError = detail;
        endReason = "process-failure";
        r.events.push({
          ...this.now(),
          kind: "process-error",
          details: `${id}: ${detail}`,
        });
        controller.abort();
      },
    );
    const snapshot = (includeRaw = true): MonitorSegment => {
      const full = probe.snapshot(includeRaw);
      const { session, samples, ...data } = full;
      const limit = this.end?.seconds;
      // Preserve probes and responses recorded while draining, with a distinct
      // exclusion for any sends outside the requested measurement duration.
      return {
        ...data,
        segmentId,
        ...(endReason && { endReason }),
        samples: samples.map((s) =>
          limit !== undefined &&
          s.timeSeconds !== null &&
          s.timeSeconds >= limit
            ? { ...s, monitorExclusion: "after-stop" as const }
            : s,
        ),
        startedSeconds: probe.started,
        endedSeconds: probe.ended,
        startedAt: timestamp(this.clock, probe.started),
        endedAt: timestamp(this.clock, probe.ended),
        processError,
        nativeSummary: session?.nativeSummary ?? null,
      };
    };
    const work = probe.done.then(() => {
      r.segments.push(snapshot());
      this.processes.delete(id);
      if (!this.end && processError && this.targets.get(id) === host) {
        const failedQuickly = probe.ended - probe.started < 10;
        const failures = failedQuickly
          ? Math.min((this.shortFailures.get(id) ?? 0) + 1, 5)
          : 1;
        this.shortFailures.set(id, failures);
        const timer = setTimeout(
          () => {
            this.retries.delete(id);
            const target = this.targets.get(id);
            if (target) this.launch(id, target, config);
          },
          250 * 2 ** (failures - 1),
        );
        this.retries.set(id, timer);
      }
    });
    const track: Probe = {
      stop: (reason) => {
        endReason ??= reason;
        controller.abort();
      },
      work,
      snapshot,
    };
    this.processes.set(id, track);
    this.tasks.add(work);
    void work.finally(() => this.tasks.delete(work));
  }

  private async run(config: Config, input: MeasurementInput) {
    const r = this.result!;
    const store = new MeasurementStore(config);
    const signal = this.checks!.signal;
    let release: (() => Promise<void>) | undefined;
    let lastCheck = -Infinity;
    let lastRssi = -Infinity;
    let lastTick = { ...this.now(), wall: Date.now() };
    let checkpoint = 0;
    let retryAt = 0;
    let gateway: string | null = null;
    let pathVerified = !r.parallel;
    let lastWan: string | null = null;
    const setPeriod = (
      attribution: "original" | "changed" | "unknown",
      seconds: number,
    ) => {
      const previous = r.networkPeriods.at(-1);
      if (previous?.attribution === attribution) return;
      if (previous) previous.endedAtSeconds = seconds;
      r.networkPeriods.push({
        startedAtSeconds: seconds,
        endedAtSeconds: null,
        attribution,
      });
    };
    try {
      release = await this.lock();
      signal.throwIfAborted();
      setPeriod("unknown", 0);
      const duration =
        r.monitor.durationMinutes === null
          ? Infinity
          : r.monitor.durationMinutes * 60;
      const endTimer = Number.isFinite(duration)
        ? setTimeout(() => {
            if (!this.end) this.end = { reason: "duration", seconds: duration };
            this.checks?.abort();
          }, duration * 1000)
        : undefined;
      try {
        while (!this.end) {
          let moment = this.now();
          const wallDelta = Date.now() - lastTick.wall;
          const woke = wallDelta > this.refreshMs + 10000;
          if (woke) {
            // Some macOS clocks pause during sleep. Prefer the wall-clock gap
            // only when there is also a long heartbeat gap.
            const offset =
              (Date.now() - this.clock.epoch) / 1000 - moment.seconds;
            if (offset > 10) {
              this.clock.sleepOffset = (this.clock.sleepOffset ?? 0) + offset;
              moment = this.now();
            }
            r.events.push({
              ...moment,
              kind: "sleep-gap",
              sinceSeconds: lastTick.seconds,
              details:
                "Possible system sleep or a stalled process. Probes in this interval are excluded from loss statistics.",
            });
          }
          lastTick = { ...moment, wall: Date.now() };
          if (moment.seconds >= duration) {
            this.end = { reason: "duration", seconds: duration };
            break;
          }
          if (woke || moment.seconds - lastCheck >= this.networkCheckSeconds) {
            const previous = r.networkChecks.at(-1)?.network;
            // System Profiler is read initially and sparingly thereafter.
            const readRssi = moment.seconds - lastRssi >= 300;
            const current = await this.detect(
              this.manager,
              signal,
              readRssi,
              true,
            );
            if (readRssi) lastRssi = moment.seconds;
            else if (
              !r.parallel && current.rssiDbm === null &&
              previous &&
              !networkChanged(previous, current) &&
              previous.ssid === current.ssid
            )
              current.rssiDbm = previous.rssiDbm;
            current.vpn = /^(utun|tun|tap|ppp|ipsec)\d+$/.test(
              current.interface ?? "",
            )
              ? "tunnel-route"
              : "unknown";
            const checked = this.now();
            if (!r.network) {
              r.network = current;
              const expected = config.providers[input.provider].expectedSsids;
              if (
                current.ssid &&
                expected.length &&
                !expected.includes(current.ssid) &&
                !input.confirmSsidMismatch
              )
                throw new Error(
                  "SSID mismatch. Refresh network information and confirm before starting.",
                );
              r.warnings.push(...current.warnings);
            }
            const path = r.parallel ? current as InterfacePath : null;
            const priorPath = r.parallel ? previous as InterfacePath | undefined : undefined;
            const initialSsid = r.network.ssid;
            const wifiUncertain = !!(path && initialSsid && path.ssid !== initialSsid);
            pathVerified = !r.parallel || (
              current.interface === r.parallel.interface &&
              path?.verified === true && !wifiUncertain
            );
            if (wifiUncertain && priorPath?.ssid === initialSsid && previous)
              r.events.push({
                ...checked, kind: "binding-uncertain", sinceSeconds: lastCheck,
                details: "Wi-Fi no longer reports the original SSID. Probes are paused and recent samples are excluded until the assignment can be verified.",
              });
            if (path) {
              path.attribution = !pathVerified ? "paused"
                : path.connectionType === "Wi-Fi" && !initialSsid ? "uncertain" : "confirmed";
              const fields = (["localIPv4", "route", "verified"] as const)
                .filter((key) => priorPath && path[key] !== priorPath[key]);
              const publicChanged = pathVerified && lastWan && path.wanIPv4 && lastWan !== path.wanIPv4;
              if (fields.length || publicChanged)
                r.events.push({
                  ...checked, kind: "path-change", sinceSeconds: lastCheck,
                  details: [
                    ...fields.map((key) => ({localIPv4: "Local IPv4 changed", route: "Scoped route changed", verified: "Route verification changed"})[key]),
                    ...(publicChanged ? ["Public IPv4 changed"] : []),
                  ].join("; "),
                });
              if (pathVerified && path.wanIPv4) lastWan = path.wanIPv4;
              if (priorPath && path.internet !== priorPath.internet &&
                (path.internet === "reachable" || priorPath.internet === "reachable"))
                r.events.push({
                  ...checked,
                  kind: path.internet === "reachable" ? "internet-restored" : "internet-lost",
                  sinceSeconds: lastCheck,
                  details: path.internet === "reachable"
                    ? "The interface-bound HTTPS check succeeded again."
                    : "The interface-bound HTTPS check no longer succeeds.",
                });
              if (!pathVerified) {
                for (const timer of this.retries.values()) clearTimeout(timer);
                this.retries.clear();
                this.targets.clear();
                const probes = [...this.processes.values()];
                for (const probe of probes) probe.stop("network-interface-change");
                await Promise.all(probes.map((probe) => probe.work));
              }
            }
            if (previous) {
              const changes = (
                [
                  "interface",
                  "gateway",
                  "ssid",
                  "connectionType",
                  "vpn",
                  "rssiDbm",
                ] as const
              ).filter(
                (key) =>
                  previous[key] !== current[key] &&
                  (key !== "rssiDbm" || current.rssiDbm !== null),
              );
              const connection =
                (priorPath ? priorPath.link === "connected" && path?.link === "disconnected" :
                  previous.gateway && !current.gateway)
                  ? "disconnected"
                  : (priorPath ? priorPath.link === "disconnected" && path?.link === "connected" :
                    !previous.gateway && current.gateway)
                    ? "reconnected"
                    : null;
              if (changes.length || connection)
                r.events.push({
                  ...checked,
                  kind: connection ?? "network-change",
                  sinceSeconds: lastCheck,
                  details:
                    changes
                      .map(
                        (key) =>
                          `${key}: ${previous[key] ?? "unknown"} → ${current[key] ?? "unknown"}`,
                      )
                      .join("; ") || (path ? "Interface link status changed." : "Default route availability changed."),
                });
            }
            let attribution: "original" | "changed" | "unknown" =
              !pathVerified ||
              !current.gateway ||
              !r.network.gateway ||
              (current.connectionType === "Wi-Fi" &&
                (!current.ssid || !r.network.ssid))
                ? "unknown"
                : networkChanged(r.network, current) ||
                    r.network.vpn !== current.vpn
                  ? "changed"
                  : "original";
            const expected = config.providers[input.provider].expectedSsids;
            if (
              current.ssid &&
              expected.length &&
              !expected.includes(current.ssid)
            )
              attribution = "changed";
            if (
              previous &&
              r.networkPeriods.at(-1)?.attribution !== attribution &&
              checked.seconds > lastCheck
            )
              setPeriod("unknown", lastCheck);
            setPeriod(attribution, checked.seconds);
            r.networkChecks.push({
              phase: "monitor",
              at: checked.at,
              network: current,
            });
            lastCheck = checked.seconds;
            const nextGateway =
              pathVerified && current.gateway && isIP(current.gateway) === 4
                ? current.gateway
                : null;
            const interfaceChanged =
              previous && previous.interface !== current.interface;
            if (gateway !== nextGateway || interfaceChanged) {
              const retry = this.retries.get("router");
              clearTimeout(retry);
              this.retries.delete("router");
              this.targets.delete("router");
              const router = this.processes.get("router");
              if (router) {
                router.stop(
                  interfaceChanged
                    ? "network-interface-change"
                    : "gateway-change",
                );
                await router.work;
              }
              gateway = nextGateway;
            }
          }
          if (this.end) break;
          if (gateway) this.targets.set("router", gateway);
          // Match the quality-test targets by default and honor its configured targets.
          if (pathVerified) {
            for (const target of config.ping.targets)
              this.targets.set(target.id, target.host);
          }
          for (const [id, host] of this.targets) this.launch(id, host, config);
          if (moment.seconds >= checkpoint && moment.seconds >= retryAt) {
            try {
              await store.checkpoint(this.snapshot(true)!, r.segments.length);
              checkpoint = moment.seconds + 60;
            } catch {
              if (
                !r.warnings.includes(
                  "A monitoring checkpoint could not be saved.",
                )
              )
                r.warnings.push("A monitoring checkpoint could not be saved.");
              retryAt = moment.seconds + 60;
            }
          }
          this.emit();
          await abortableDelay(this.refreshMs, signal);
        }
      } finally {
        clearTimeout(endTimer);
      }
    } catch (error) {
      if (!this.end) {
        this.end = { reason: "failed", seconds: elapsedSeconds(this.clock) };
        r.errors.push(error instanceof Error ? error.message : String(error));
      }
    } finally {
      for (const timer of this.retries.values()) clearTimeout(timer);
      this.retries.clear();
      // Wait for in-flight replies after Stop & Save or automatic completion.
      if (
        this.processes.size &&
        ["stopped", "duration"].includes(this.end!.reason)
      )
        await abortableDelay(
          config.ping.responseTimeoutMs,
          new AbortController().signal,
        );
      for (const probe of this.processes.values()) probe.stop("stopped");
      await Promise.all([...this.tasks]);
      const result = this.snapshot(true)!;
      const ended = this.end!;
      result.metadata.endedAt = timestamp(this.clock, ended.seconds);
      const period = result.networkPeriods.at(-1);
      if (period) period.endedAtSeconds = ended.seconds;
      result.termination = ended.reason;
      const usable = Object.values(result.statistics).some(
        (stats) => !!stats.sent,
      );
      const status =
        ended.reason === "cancelled" ||
        ended.reason === "interrupted" ||
        ended.reason === "failed"
          ? ended.reason
          : usable
            ? "successful"
            : "failed";
      if (!usable && status === "failed")
        result.errors.push("No usable probes were recorded.");
      result.validity = {
        valid: status === "successful",
        status,
        reasons: [...result.errors],
      };
      try {
        if (release) {
          const outcome = await store.save([result]);
          if (outcome[0]?.status === "conflict")
            throw new Error("Conflicting saved monitoring session.");
          await store.clearCheckpoint(result.metadata.id);
        }
      } catch (error) {
        result.errors.push(
          `Monitoring result could not be saved: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        await release?.();
        this.result = result;
        this.task = null;
        this.emit();
      }
    }
  }
}

export function updateIssue(
  issue: ConnectionIssue | undefined,
  category: IssueCategory,
  note: string,
) {
  if (!issue) throw new Error("Connection issue not found.");
  if (
    !issueCategories.includes(category) ||
    typeof note !== "string" ||
    note.length > 2000
  )
    throw new Error(
      "Choose a supported category and a note of at most 2000 characters.",
    );
  issue.category = category;
  issue.note = note;
}
