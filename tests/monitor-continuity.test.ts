import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  monitorProbe,
  PingParser,
  timestamp,
} from "../src/measurement/ping.js";
import {
  ProcessManager,
  type CommandOptions,
} from "../src/measurement/process.js";
import { coverageOf } from "../src/measurement/monitor-coverage.js";
import { monitorStatistics } from "../src/measurement/monitor-stats.js";
import { loadBaseConfig } from "../src/config.js";
import { MeasurementStore, exportJson } from "../src/history/store.js";
import { decodeImport } from "../src/history/import.js";
import type {
  LatencyMonitorResult,
  MonitorSegment,
} from "../src/measurement/monitor-types.js";

const origin = { epoch: Date.parse("2026-12-03T00:00:00Z"), monotonic: 0 };
const at = (seconds: number) => timestamp(origin, seconds).slice(11, 26);
function packet(parser: PingParser, index: number, received = true) {
  const sequence = index % 65536;
  parser.line(`${at(index)} 64 bytes to x: icmp_seq=${sequence}`, index);
  if (received)
    parser.line(
      `${at(index + 0.001)} 64 bytes from x: icmp_seq=${sequence} ttl=58 time=1.000 ms`,
      index + 0.001,
    );
}

test("continuous native invocation streams diagnostics with no count, deadline or output cap", async () => {
  let captured: CommandOptions | undefined;
  let runs = 0;
  let finish!: () => void;
  class Manager extends ProcessManager {
    override run(
      command: string,
      args: string[],
      options: CommandOptions = {},
    ) {
      runs++;
      assert.equal(command, "/sbin/ping");
      assert.ok(!args.includes("-c") && !args.includes("-t"));
      assert.deepEqual(args.slice(-3), ["-i", "2", "1.1.1.1"]);
      captured = options;
      return new Promise<{
        stdout: string;
        stderr: string;
        code: number;
        durationSeconds: number;
      }>((resolve) => {
        finish = () =>
          resolve({ stdout: "", stderr: "", code: 0, durationSeconds: 750 });
      });
    }
  }
  const stop = new AbortController();
  const clock = { ...origin, epoch: Date.now(), monotonic: performance.now() };
  const errors: string[] = [];
  const probe = monitorProbe(
    new Manager(),
    { id: "cloudflare", host: "1.1.1.1" },
    2,
    2000,
    clock,
    stop.signal,
    (error) => errors.push(error),
  );
  assert.equal(captured?.timeoutMs, null);
  assert.equal(captured?.streamOutput, true);
  for (let n = 0; n < 375; n++) {
    captured!.onStdout!("request and reply\n");
    captured!.onLine!(`64 bytes to 1.1.1.1: icmp_seq=${n}`);
    captured!.onLine!(
      `64 bytes from 1.1.1.1: icmp_seq=${n} ttl=58 time=1.000 ms`,
    );
  }
  assert.equal(runs, 1);
  assert.equal(probe.snapshot(false).samples.length, 375);
  assert.equal(probe.snapshot(false).raw, null);
  stop.abort();
  finish();
  await probe.done;
  assert.equal(probe.snapshot().stats.received, 375);
  assert.match(probe.snapshot().raw ?? "", /request and reply/);
  assert.deepEqual(errors, []);
});

test("one process can span 24 hours and unwrap ICMP 65535 → 0 without merging samples", () => {
  const parser = new PingParser(2000, origin, true);
  for (let index = 0; index < 86400; index++)
    packet(parser, index, index !== 65534);
  // A delayed reply for an older sequence arrives out of order after wrap.
  parser.line(
    `${at(65535.5)} 64 bytes from x: icmp_seq=65534 ttl=58 time=1500.000 ms`,
    65536.1,
  );
  const r = parser.result("cloudflare", "1.1.1.1", "");
  assert.equal(r.samples.length, 86400);
  assert.deepEqual(
    r.samples.slice(65535, 65538).map((p) => p.sequence),
    [65535, 0, 1],
  );
  assert.equal(r.samples[65536]!.sequenceIndex, 65536);
  assert.equal(r.samples[65536]!.timeSeconds, 65536);
  assert.equal(r.samples[65534]!.reportedRttMs, 1500);
  assert.equal(r.stats.lost, 0);
  assert.equal(r.samples[0]?.latencyMs, 1);
});

function segment(
  id: MonitorSegment["id"],
  start: number,
  end: number,
  reason?: MonitorSegment["endReason"],
): MonitorSegment {
  const parser = new PingParser(2000, origin, true);
  for (let n = start; n < end; n++) {
    parser.line(`${at(n)} 64 bytes to x: icmp_seq=${n - start}`, n);
    if (n !== start + 1)
      parser.line(
        `${at(n + 0.001)} 64 bytes from x: icmp_seq=${n - start} ttl=58 time=1.000 ms`,
        n + 0.001,
      );
  }
  const result = parser.result(id, "192.0.2.1", "request and reply\n");
  return {
    ...result,
    segmentId: `${id}-${start}`,
    startedSeconds: start,
    endedSeconds: end,
    startedAt: timestamp(origin, start),
    endedAt: timestamp(origin, end),
    processError: reason === "process-failure" ? "socket exited" : null,
    ...(reason && { endReason: reason }),
    nativeSummary: null,
  };
}

test("coverage separates restart, sleep and loss and uses the intersection of targets", () => {
  const segments = [
    segment("router", 0, 10),
    segment("google", 0, 10),
    segment("cloudflare", 0, 3, "process-failure"),
    segment("cloudflare", 5, 10),
  ];
  const info = coverageOf(
    segments,
    [
      {
        kind: "sleep-gap",
        sinceSeconds: 7,
        seconds: 8,
        at: timestamp(origin, 8),
        details: "gap",
      },
    ],
    10,
    1,
  );
  assert.equal(info.coverage.monitoredSeconds, 7);
  assert.equal(info.coverage.unmonitoredSeconds, 3);
  assert.equal(info.coverage.coveragePercent, 70);
  assert.equal(info.coverage.processRestarts, 1);
  assert.equal(info.coverage.targets.router.monitoredSeconds, 9);
  assert.deepEqual(
    info.gaps
      .find((g) => g.target === "cloudflare" && g.startSeconds === 3)
      ?.reasons.sort(),
    ["process-failure", "process-restart"],
  );
  assert.ok(info.gaps.some((g) => g.reasons.includes("sleep-gap")));
  assert.equal(monitorStatistics(segments, 1, 10).cloudflare?.lost, 2);
  assert.equal(segments.at(-1)?.samples[0]?.sequence, 0);
  assert.equal(segments.at(-1)?.samples[0]?.timeSeconds, 5);
});

test("continuous checkpoints store small deltas and recover timestamps, coverage and raw output", async () => {
  const directory = await mkdtemp(join(tmpdir(), "continuous-journal-test-"));
  const config = {
    ...(await loadBaseConfig()),
    measurementsDirectory: directory,
  };
  try {
    const store = new MeasurementStore(config);
    const first = segment("cloudflare", 0, 100);
    const running: LatencyMonitorResult = {
      measurementType: "latency-monitor",
      schemaVersion: 2,
      pingTimingVersion: 2,
      monitoringMethodologyVersion: 2,
      metadata: {
        id: "journal",
        provider: "a1",
        tariffDownloadMbps: 100,
        tariffUploadMbps: 20,
        startedAt: timestamp(origin, 0),
        durationSeconds: 100,
        endedAt: null,
        macOSVersion: null,
        tools: {},
        methodology: config,
      },
      monitor: {
        durationMinutes: null,
        intervalSeconds: 1,
        initialActivity: "Normal usage",
        note: "",
      },
      network: null,
      networkChecks: [],
      networkPeriods: [],
      events: [],
      warnings: [],
      errors: [],
      validity: { valid: false, status: "running", reasons: [] },
      termination: null,
      segments: [first],
      statistics: {},
      issues: [],
      activityChanges: [],
      issueCount: 0,
      issuesPerHour: 0,
    };
    await store.checkpoint(running);
    const second = segment("cloudflare", 0, 160);
    second.samples[0] = { ...second.samples[0]!, reportedRttMs: 60_000 };
    second.raw = first.raw + "continued\n";
    second.stderr = "local diagnostic\n";
    running.segments = [second];
    running.metadata.durationSeconds = 160;
    Object.assign(running, coverageOf(running.segments, [], 160, 1));
    await store.checkpoint(running);
    const parts = (await readdir(directory)).filter((name) =>
      name.endsWith(".part"),
    );
    assert.equal(parts.length, 2);
    const delta = await Promise.all(
      parts.map(async (name) =>
        JSON.parse(await readFile(join(directory, name), "utf8")),
      ),
    );
    assert.deepEqual(delta.find((p) => p.offset === 68)?.samples.length, 92);
    assert.deepEqual(await new MeasurementStore(config).recoverMonitors(), []);
    const records = (await store.load()).records.map((row) => row.result);
    assert.equal(records.length, 1);
    const result = records[0]!;
    assert.ok(result.measurementType === "latency-monitor");
    assert.equal(result.termination, "interrupted");
    assert.deepEqual(result.segments, [second]);
    assert.deepEqual(result.coverage, running.coverage);
    const backup = await decodeImport({
      filename: "backup.json",
      text: JSON.stringify(exportJson(records)),
    });
    assert.deepEqual(backup.candidates[0]?.result, result);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("failed probe restarts independently and Stop & Save captures a pending reply", async () => {
  const { LatencyMonitor } = await import("../src/measurement/monitor.js");
  const { elapsedSeconds } = await import("../src/measurement/ping.js");
  const { setTimeout: delay } = await import("node:timers/promises");
  const directory = await mkdtemp(join(tmpdir(), "continuous-restart-"));
  const base = await loadBaseConfig();
  const config = {
    ...base,
    measurementsDirectory: directory,
    ping: { ...base.ping, responseTimeoutMs: 40 },
  };
  const launches: Record<string, number> = {};
  let capturePending: (() => void) | undefined;
  const fake: typeof monitorProbe = (
    _manager,
    target,
    _interval,
    timeout,
    clock,
    signal,
    failed,
  ) => {
    const start = elapsedSeconds(clock);
    launches[target.id] = (launches[target.id] ?? 0) + 1;
    const parser = new PingParser(timeout, clock, true);
    const lineTime = (seconds: number) =>
      timestamp(clock, seconds).slice(11, 26);
    parser.line(`${lineTime(start)} 64 bytes to x: icmp_seq=0`, start);
    let joined!: () => void;
    let end: number | undefined;
    const done = new Promise<void>((resolve) => {
      joined = () => {
        end = elapsedSeconds(clock);
        resolve();
      };
    });
    signal.addEventListener("abort", joined, { once: true });
    const reply = () =>
      parser.line(
        `${lineTime(start + 0.02)} 64 bytes from x: icmp_seq=0 ttl=58 time=20.000 ms`,
        elapsedSeconds(clock),
      );
    if (target.id === "cloudflare" && launches.cloudflare === 1) {
      setTimeout(() => {
        failed("simulated socket failure");
        joined();
      }, 15);
    } else if (target.id === "cloudflare") capturePending = reply;
    else reply();
    return {
      start,
      started: start,
      get ended() {
        return end ?? elapsedSeconds(clock);
      },
      done,
      snapshot: () => parser.result(target.id, target.host, "native output\n"),
    };
  };
  const monitor = new LatencyMonitor(
    undefined,
    async () => ({
      interface: "en0",
      connectionType: "Wi-Fi",
      gateway: "192.0.2.1",
      ssid: "Example",
      rssiDbm: -55,
      warnings: [],
    }),
    fake,
    async () => async () => {},
    5,
  );
  try {
    monitor.start(
      { provider: "a1", downloadMbps: 100, uploadMbps: 20 },
      {
        durationMinutes: null,
        intervalSeconds: 1,
        initialActivity: "Normal usage",
        note: "",
      },
      config,
    );
    for (let i = 0; i < 100 && !capturePending; i++) await delay(5);
    assert.ok(capturePending);
    const stopped = monitor.stop();
    setTimeout(capturePending, 20);
    await stopped;
    const result = monitor.result!;
    const external = result.segments.filter(
      (segment) => segment.id === "cloudflare",
    );
    assert.equal(external.length, 2);
    assert.equal(launches.google, 1);
    assert.equal(external[0]?.endReason, "process-failure");
    assert.notEqual(external[0]?.segmentId, external[1]?.segmentId);
    assert.equal(external[0]?.timeOrigin, external[1]?.timeOrigin);
    assert.ok(
      external[1]!.samples[0]!.timeSeconds! >
        external[0]!.samples[0]!.timeSeconds!,
    );
    assert.equal(result.statistics.cloudflare?.received, 1);
    assert.equal(result.statistics.cloudflare?.lost, 0);
    assert.equal(result.coverage?.processRestarts, 1);
    assert.ok(
      result.gaps?.some(
        (gap) =>
          gap.target === "cloudflare" &&
          gap.reasons.includes("process-failure"),
      ),
    );
    assert.equal((await new MeasurementStore(config).load()).records.length, 1);
  } finally {
    await monitor.stop("cancelled");
    await rm(directory, { force: true, recursive: true });
  }
});
