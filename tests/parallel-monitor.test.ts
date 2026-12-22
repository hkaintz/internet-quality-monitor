import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { loadBaseConfig } from "../src/config.js";
import { decodeImport } from "../src/history/import.js";
import { exportJson, MeasurementStore } from "../src/history/store.js";
import { InterfaceDiscovery, type InterfacePath } from "../src/measurement/interface-path.js";
import { LatencyMonitor } from "../src/measurement/monitor.js";
import { buildComparison } from "../src/measurement/monitor-comparison.js";
import { availabilityOf, summarizeAvailability } from "../src/measurement/monitor-outages.js";
import { ParallelMonitor } from "../src/measurement/parallel-monitor.js";
import { assessSegment } from "../src/measurement/monitor-stats.js";
import type { LatencyMonitorResult, MonitorSegment } from "../src/measurement/monitor-types.js";
import { ProcessManager, type CommandOptions } from "../src/measurement/process.js";
import { isLatencyMonitor, type PingSample, type TargetId } from "../src/types.js";

const base = await loadBaseConfig();
const configInput = {
  durationMinutes: null, intervalSeconds: 1, initialActivity: "Normal usage", note: "Quiet",
};
const input = (provider: string, name: string) => ({
  provider, interface: name, downloadMbps: 100, uploadMbps: 20, monitor: configInput,
});
const output = (stdout = "") => ({ stdout, stderr: "", code: 0, durationSeconds: 0 });

function path(name: string, subnet: string, wanIPv4: string): InterfacePath {
  return {
    interface: name, localIPv4: `${subnet}.2`, gateway: `${subnet}.1`,
    hardwarePort: "Ethernet", connectionType: "Ethernet", link: "connected",
    route: `default via ${subnet}.1`, verified: true, internet: "reachable",
    wanIPv4, ssid: null, rssiDbm: null, warnings: [],
  };
}

test("discovery validates both scoped routes and the gateway, then uses interface-bound HTTPS", async () => {
  const calls: string[][] = [];
  class Commands extends ProcessManager {
    override async run(command: string, args: string[]) {
      calls.push([command, ...args]);
      if (command === "/usr/sbin/networksetup") return output("Hardware Port: USB Ethernet\nDevice: en42\nEthernet Address: unused\n");
      if (command === "/sbin/ifconfig") {
        if (args[0] === "-l") return output("lo0 en42 en43 en44\n");
        if (args[0] === "lo0") return output("lo0: flags=8049<UP,LOOPBACK,RUNNING>\n\tinet 127.0.0.1\n");
        if (args[0] === "en43") return output("en43: flags=8863<UP,RUNNING>\n\tstatus: inactive\n");
        return output(`${args[0]}: flags=8863<UP,RUNNING>\n\tinet 192.0.2.2\n\tstatus: active\n`);
      }
      if (command === "/sbin/route") {
        assert.deepEqual(args.slice(0, 3), ["-n", "get", "-ifscope"]);
        return output(`destination: default\n gateway: 192.0.2.1\n interface: en42\n flags: <UP,DONE>\n`);
      }
      if (command === "/usr/bin/curl") {
        assert.equal(args[0], "-q");
        assert.deepEqual(args.slice(2, 6), ["--interface", "if!en42", "--noproxy", "*"]);
        return output("203.0.113.1");
      }
      assert.fail(`Unexpected command ${command}`);
    }
  }
  const discovery = new InterfaceDiscovery(new Commands());
  const paths = await discovery.list(["1.1.1.1", "8.8.8.8"]);
  assert.deepEqual(paths.map(p => p.verified), [false, true, false, false]);
  assert.equal(paths[1]?.gateway, "192.0.2.1");
  assert.equal(paths[1]?.wanIPv4, "203.0.113.1");
  assert.equal(paths[1]?.internet, "reachable");
  assert.equal(paths[1]?.hardwarePort, "USB Ethernet");
  assert.equal(paths[2]?.link, "disconnected");
  assert.equal(calls.filter(([cmd]) => cmd === "/usr/bin/curl").length, 1);
  assert.ok(calls.some(args => args[0] === "/sbin/route" && args.at(-1) === "192.0.2.1"));
  const count = calls.length;
  await assert.rejects(discovery.check("en42;echo", ["1.1.1.1"]), /interface name/);
  assert.equal(calls.length, count);
});

async function until(predicate: () => unknown) {
  for (let n = 0; n < 350 && !predicate(); n++) await delay(4);
  assert.ok(predicate(), "Expected an asynchronous session update.");
}

test("paired independent monitoring survives WAN and link changes, stops selectively, and round-trips the saved group", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parallel-monitor-test-"));
  const config = {
    ...base, measurementsDirectory: directory,
    ping: { ...base.ping, responseTimeoutMs: 8 },
  };
  const observations = new Map([
    ["en41", path("en41", "192.0.2", "203.0.113.1")],
    ["en42", path("en42", "198.51.100", "203.0.113.2")],
    ["en43", path("en43", "198.51.100", "203.0.113.3")],
    ["en44", { ...path("en44", "198.51.100", "203.0.113.4"), verified: false }],
  ]);
  class Discovery extends InterfaceDiscovery {
    override async check(name: string): Promise<InterfacePath> {
      return structuredClone(observations.get(name)!);
    }
  }
  const live = new Set<string>();
  const commands: string[][] = [];
  class Native extends ProcessManager {
    override async run(command: string, args: string[], options: CommandOptions = {}) {
      commands.push(args);
      assert.equal(command, "/sbin/ping");
      assert.equal(args[1], "-b");
      const name = args[2];
      const host = args.at(-1)!;
      if (name === "en43") throw new Error("ping: bad interface name");
      const id = name + ":" + host;
      live.add(id);
      options.onLine?.(`64 bytes to ${host}: icmp_seq=0`);
      options.onLine?.(`64 bytes from ${host}: icmp_seq=0 ttl=64 time=5.000 ms`);
      await new Promise<void>(resolve => options.gracefulStop!.addEventListener("abort", () => resolve(), {once: true}));
      live.delete(id);
      return output();
    }
  }
  let locks = 0;
  let releases = 0;
  const parallel = new ParallelMonitor(new Discovery(), async () => {
    locks++;
    return async () => { releases++; };
  }, detect => new LatencyMonitor(new Native(), detect, undefined, async () => async () => {}, 8, 0));
  try {
    await assert.rejects(parallel.start([input("a1", "en44"), input("magenta", "en41")], config), /no verified/);
    assert.deepEqual(commands, []);
    const start = await parallel.start([input("magenta", "en41"), input("a1", "en42")], config);
    assert.ok(start.groupId);
    assert.equal(start.sessions.length, 2);
    const [first, second] = start.sessions.map(s => parallel.session(s.id)) as [LatencyMonitor, LatencyMonitor];
    await until(() => live.size === 6 && first.result!.networkChecks.length && second.result!.networkChecks.length);
    assert.notEqual(first.result!.metadata.id, second.result!.metadata.id);
    assert.equal(first.result!.parallel!.groupId, second.result!.parallel!.groupId);
    assert.ok(Math.abs(Date.parse(first.result!.metadata.startedAt) - Date.parse(second.result!.metadata.startedAt)) < 100);
    assert.equal(first.result!.network?.gateway, "192.0.2.1");
    assert.equal(second.result!.network?.gateway, "198.51.100.1");
    const a = observations.get("en41")!;
    observations.set("en41", {...a, wanIPv4: null, internet: "unreachable"});
    await until(() => first.result!.events.some(e => e.kind === "internet-lost"));
    assert.equal(live.size, 6);
    assert.ok(!first.result!.events.some(e => e.details.includes("Public IPv4 changed")));
    assert.ok(!second.result!.events.some(e => e.kind === "internet-lost"));
    observations.set("en41", {...a, link: "disconnected", verified: false, gateway: null, wanIPv4: null, internet: "unknown"});
    await until(() => live.size === 3 && first.result!.events.some(e => e.kind === "disconnected"));
    assert.equal(first.active, true);
    observations.set("en41", {...a, wanIPv4: "203.0.113.9", localIPv4: "192.0.2.9"});
    await until(() => live.size === 6 && first.result!.events.some(e => e.kind === "reconnected"));
    assert.ok(first.result!.events.some(e => e.details.includes("Public IPv4 changed")));
    assert.ok(first.result!.events.some(e => e.details.includes("Local IPv4 changed")));
    const issue = first.markIssue();
    first.editIssue(issue.id, "Streaming interruption", "Simulated");
    await first.stop();
    assert.equal(second.active, true);
    assert.equal(live.size, 3);
    assert.equal(releases, 1);

    const extended = await parallel.start([input("drei", "en43")], config);
    assert.equal(extended.groupId, start.groupId);
    const failed = parallel.session(extended.sessions.find(s => s.interface === "en43")!.id);
    await until(() => failed.result!.events.length >= 3);
    await parallel.stopAll();
    assert.equal(live.size, 0);
    assert.equal(releases, locks);
    assert.equal(second.result!.validity.status, "successful");
    assert.equal(failed.result!.validity.status, "failed");
    assert.ok(commands.filter(args => args[2] === "en43").length >= 3);
    assert.ok(commands.every(args => args[1] === "-b" && /^en4[123]$/.test(args[2]!)));
    assert.equal(failed.result!.availability?.percent, null);

    const store = new MeasurementStore(config);
    const { records } = await store.load();
    const results = records.map(record => record.result).filter(isLatencyMonitor);
    assert.equal(results.length, 3);
    assert.ok(results.every(result => result.parallel?.groupId === start.groupId));
    assert.equal(results.find(result => result.issues.length)?.issues[0]?.note, "Simulated");
    const backup = exportJson(results);
    const decoded = await decodeImport({text: JSON.stringify(backup), filename: "measurement-history.json"});
    assert.equal(decoded.candidates.length, 3);
    assert.deepEqual(decoded.candidates.map(c => c.result), backup.measurements);
    const view = buildComparison(results, true);
    assert.equal(view.sessions.length, 3);
    assert.ok(view.sessions.every(s => s.series.every(line => line.points.every(([t]) => t >= view.start))));
  } finally {
    await parallel.stopAll("interrupted");
    await rm(directory, {recursive: true, force: true});
  }
});

function samples(id: TargetId, values: (number | null | "missing")[], offset = 0) {
  return {
    id, host: "192.0.2.1", startedSeconds: offset, endedSeconds: values.length + offset,
    samples: values.flatMap((latencyMs, sequence): PingSample[] => latencyMs === "missing" ? [] : [{
      timeSeconds: sequence + offset, latencyMs, sequence, receivedAtSeconds: null,
    }]),
  } as MonitorSegment;
}

test("full availability stays within the valid percentage range", () => {
  const duration = 0.007;
  const availability = summarizeAvailability(
    [{ start: 0, end: duration, state: "available" }], [], duration,
  );
  assert.equal(availability.percent, 100);
});

test("outages use overlapping probe timestamps, separate gateway loss, and exclude uncertainty", () => {
  const r = availabilityOf([
    samples("router", [5, 5, 5, null, null, 5, 5, 5, 5]),
    samples("cloudflare", [10, null, null, null, null, 10, "missing", null, 10]),
    samples("google", [20, null, null, null, null, 20, "missing", null, 20], 0.1),
  ], 1, 9.1);
  assert.equal(r.outageCount, 1);
  assert.equal(r.outages[0]?.start, 1.1);
  assert.equal(r.outages[0]?.end, 5);
  assert.ok(r.outages[0]?.periods.some(p => p.state === "external-only"));
  assert.ok(r.outages[0]?.periods.some(p => p.state === "including-gateway"));
  assert.ok(r.unknownSeconds >= 1);
  assert.equal(r.outages[0]?.ongoing, false);
  assert.deepEqual(r.outages[0]?.targets, ["router", "cloudflare", "google"]);

  const ongoing = availabilityOf([
    samples("cloudflare", [20, null, null, null, "missing"]),
    samples("google", [10, null, null, null, "missing"], 0.3),
  ], 1, 5);
  assert.equal(ongoing.outages[0]?.ongoing, true);
  assert.ok(ongoing.outages[0]?.periods.every(p => p.state === "gateway-unknown"));
  const review = assessSegment(samples("google", [4, 5, 6]), {
    events: [{at: "2026-12-01T10:00:02Z", kind: "binding-uncertain", details: "Wi-Fi changed", sinceSeconds: 1, seconds: 2}],
    metadata: {},
  } as Parameters<typeof assessSegment>[1]);
  assert.equal(review[1]?.monitorExclusion, "interface-uncertain");
  assert.equal(review[0]?.monitorExclusion, undefined);
});

test("overlap uses absolute time and separates simultaneous from exclusive outages", () => {
  const available = [10, 10, 10, 10, 10, 10, 10, 10];
  const a = [10, 10, null, null, null, 10, 10, 10];
  const b = [10, null, null, null, 10, 10, 10, 10];
  const origin = Date.parse("2026-12-01T10:00:00Z");
  const session = (offset: number, values: typeof a) => {
    const segments = [
      samples("router", available), samples("cloudflare", values), samples("google", values),
    ];
    return {
      metadata: { id: String(offset), startedAt: new Date(origin + offset * 1000).toISOString(), durationSeconds: 8 },
      monitor: { intervalSeconds: 1 }, validity: { status: "successful" },
      networkChecks: [], activityChanges: [], events: [], issues: [], statistics: {},
      segments, availability: availabilityOf(segments, 1, 8, false),
    } as unknown as LatencyMonitorResult;
  };
  const result = buildComparison([session(0, a), session(2, b)], true);
  assert.equal(result.comparisonStart, origin + 2000);
  assert.equal(result.end, origin + 8000);
  assert.deepEqual(result.sessions.map(s => s.concurrentSeconds), [2, 2]);
  assert.deepEqual(result.sessions.map(s => s.exclusiveSeconds), [1, 1]);
  assert.ok(result.sessions.every(s => s.series.some(line => line.points.some(([t]) => t === result.comparisonStart))));
  assert.equal(buildComparison([session(0, a), session(9, b)], true).sessions[0]?.availability.percent, null);
});
