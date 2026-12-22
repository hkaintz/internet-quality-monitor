import { request } from "node:http";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadBaseConfig,
  validateConfig,
  validateInput,
} from "../src/config.js";
import { PingParser } from "../src/measurement/ping.js";
import {
  statistics,
  percentile,
  compare,
} from "../src/measurement/statistics.js";
import {
  parseOokla,
  parseOoklaProgress,
} from "../src/measurement/speedtest.js";
import { parseNetworkQuality } from "../src/measurement/network-quality.js";
import { formatCell, columns, tsvHeaders, tsvRow } from "../src/export/tsv.js";
import { networkChanged } from "../src/measurement/network-info.js";
import { ProcessManager, abortableDelay } from "../src/measurement/process.js";
import { MeasurementRunner } from "../src/measurement/runner.js";
import { createApp } from "../src/server/app.js";
import type { NetworkInfo, PingResult, Result } from "../src/types.js";
const config = await loadBaseConfig();
const fixture = async (name: string) =>
  readFile(new URL(`../../tests/fixtures/${name}`, import.meta.url), "utf8");
function parsePing(raw: string) {
  const p = new PingParser(2000);
  raw.split("\n").forEach((line, i) => p.line(line, i));
  return p.result("cloudflare", "1.1.1.1", raw);
}
const network: NetworkInfo = {
  interface: "en0",
  gateway: "192.0.2.1",
  ssid: "Example",
  connectionType: "Wi-Fi",
  rssiDbm: null,
  warnings: [],
};
test("native macOS ping fixture and population deviation", async () => {
  const p = parsePing(await fixture("ping-macos.txt"));
  assert.equal(p.stats.sent, 3);
  assert.equal(p.stats.received, 3);
  assert.equal(p.stats.medianMs, 0.174);
  assert.equal(p.stats.lossPercent, 0);
  assert.ok(Math.abs(p.stats.stddevMs! - 0.02859) < 0.001);
});
test("timeouts do not finalize packet loss; delayed replies, duplicates and gaps", () => {
  const raw = `Request timeout for icmp_seq 0\n64 bytes from 1.1.1.1: icmp_seq=0 ttl=58 time=1400.5 ms\n64 bytes from 1.1.1.1: icmp_seq=0 ttl=58 time=1400.5 ms (DUP!)\nRequest timeout for icmp_seq 1\nRequest timeout for icmp_seq 2\n64 bytes from 1.1.1.1: icmp_seq=3 ttl=58 time=2 ms\n5 packets transmitted, 2 packets received, 60.0% packet loss`;
  const p = parsePing(raw);
  assert.equal(p.stats.received, 2);
  assert.equal(p.stats.lost, 3);
  assert.equal(p.stats.maxConsecutiveLoss, 2);
  assert.equal(p.samples[1]!.latencyMs, null);
  assert.equal(p.stats.spikes200, 1);
});
test("responses beyond defined timeout remain losses and summary discrepancy is warned", () => {
  const p = parsePing(
    "64 bytes from 1.1.1.1: icmp_seq=0 ttl=58 time=2500 ms\n1 packets transmitted, 1 packets received",
  );
  assert.equal(p.stats.received, 0);
  assert.equal(p.warnings.length, 1);
});
test("linear interpolation median, P95/P99, deviation and strict spike thresholds", () => {
  const values = [0, 50, 100, 200, 300];
  const s = statistics(
    values.map((latencyMs, sequence) => ({
      sequence,
      timeSeconds: sequence,
      latencyMs,
      receivedAtSeconds: sequence,
    })),
  );
  assert.equal(s.medianMs, 100);
  assert.equal(s.p95Ms, 280);
  assert.equal(s.p99Ms, 296);
  assert.equal(s.averageMs, 130);
  assert.deepEqual([s.spikes50, s.spikes100, s.spikes200], [3, 2, 1]);
  assert.equal(percentile([], 0.5), null);
  assert.equal(statistics([]).averageMs, null);
});
test("all lost packets preserve null latencies", () => {
  const p = parsePing(
    "3 packets transmitted, 0 packets received, 100.0% packet loss",
  );
  assert.equal(p.stats.maxConsecutiveLoss, 3);
  assert.equal(p.stats.averageMs, null);
  assert.equal(p.stats.lossPercent, 100);
});
const ooklaExample = {
  type: "result",
  ping: { latency: 12.3, jitter: 0.4 },
  download: {
    bandwidth: 12500000,
    bytes: 50000000,
    latency: { iqm: 30.2, jitter: 1.2 },
  },
  upload: {
    bandwidth: 2500000,
    bytes: 10000000,
    latency: { iqm: 42.1, jitter: 2.1 },
  },
  packetLoss: 0,
  server: {
    id: 123,
    name: "Example",
    location: "Vienna",
    host: "example.test",
  },
};
test("Ookla bytes/s to Mbps, latency iqm and exact server match", () => {
  const r = parseOokla(JSON.stringify(ooklaExample), 123, 21);
  assert.equal(r.downloadMbps, 100);
  assert.equal(r.uploadMbps, 20);
  assert.equal(r.downloadLatencyMs, 30.2);
  assert.equal(r.durationSeconds, 21);
  assert.throws(
    () => parseOokla(JSON.stringify(ooklaExample), 124, 21),
    /mismatch/,
  );
  assert.throws(() => parseOokla("{}", 123, 1), /final result/);
  assert.throws(() => parseOokla("invalid", 123, 1), /invalid.*JSON/);
});
test("missing optional Ookla metrics remain null; required fields reject", () => {
  const v = structuredClone(ooklaExample) as any;
  delete v.packetLoss;
  delete v.download.latency;
  const r = parseOokla(JSON.stringify(v), 123, 1);
  assert.equal(r.packetLossPercent, null);
  assert.equal(r.downloadLatencyMs, null);
  delete v.upload.bandwidth;
  assert.throws(() => parseOokla(JSON.stringify(v), 123, 1), /bandwidth/);
});
const nqExample = {
  dl_throughput: 78971840,
  ul_throughput: 48456352,
  base_rtt: 40.841251373291016,
  responsiveness: 270.4736328125,
  test_endpoint: "defra1-edge-fx-015.aaplimg.com",
  il_h2_req_resp: [31.213, 28.275],
  il_tcp_handshake_443: [25, 30],
  il_tls_handshake: [43, 65],
  lud_foreign_h2_req_resp: [343, 334, 239],
  dl_flows: 5,
  ul_flows: 5,
  dl_bytes_transferred: 41383286,
  ul_bytes_transferred: 17891327,
  other: { protocols_seen: { h2: 67 } },
};
test("real macOS networkQuality field units and documented derived metrics", () => {
  const r = parseNetworkQuality(JSON.stringify(nqExample), 5.231);
  assert.equal(r.downloadMbps, 78.97184);
  assert.equal(r.uploadMbps, 48.456352);
  assert.equal(r.loadedLatencyMs, 60000 / nqExample.responsiveness);
  assert.equal(r.idleResponsivenessRpm, 60000 / nqExample.base_rtt);
  assert.equal(r.classification, null);
  assert.equal(r.downloadAccuracy, null);
  assert.equal(r.transportLatencyMs, 27.5);
  assert.equal(r.endpoint, nqExample.test_endpoint);
  assert.throws(() => parseNetworkQuality('{"error_code":-1003}', 1), /failed/);
  assert.throws(() => parseNetworkQuality("{}", 1), /lacks/);
});
test("target-specific comparisons preserve missing values", () => {
  const a = parsePing(
    "64 bytes from x: icmp_seq=0 ttl=58 time=10 ms\n1 packets transmitted, 1 packets received",
  );
  const b = parsePing(
    "64 bytes from x: icmp_seq=0 ttl=58 time=30 ms\n1 packets transmitted, 1 packets received",
  );
  assert.equal(compare([a], [b])[0]!.medianIncreaseMs, 20);
  assert.equal(compare([a], [])[0]!.medianIncreaseMs, null);
});
function exampleResult(): Result {
  const runner = new MeasurementRunner(
    new ProcessManager(),
    async () => network,
    async () => ({ ready: false, versions: {}, issues: ["Fixture only"] }),
    async () => async () => {},
    async () => {},
  );
  const c = structuredClone(config);
  c.speedtest.serverId = 123;
  const r = runner.start(
    { provider: "magenta", downloadMbps: 100, uploadMbps: 20 },
    c,
  );
  runner.cancel();
  return {
    ...structuredClone(r),
    metadata: {
      ...r.metadata,
      startedAt: "2026-12-02T12:05:06Z",
      durationSeconds: 123.456,
    },
    validity: { valid: true, status: "successful", reasons: [] },
    network,
    ookla: parseOokla(JSON.stringify(ooklaExample), 123, 21),
    networkQuality: parseNetworkQuality(JSON.stringify(nqExample), 5),
  };
}
test("stable single-definition TSV columns, Vienna dates and decimal commas", () => {
  const r = exampleResult(),
    row = tsvRow(r).split("\t");
  assert.equal(row.length, columns.length);
  assert.equal(tsvHeaders().split("\t").length, row.length);
  assert.equal(row.length, 140);
  assert.equal(row[0], "02.12.2026");
  assert.equal(row[1], "13:05:06");
  assert.ok(row.includes("123,456"));
  assert.equal(formatCell(null), "");
  assert.equal(formatCell(0), "0");
  assert.equal(formatCell(1234.56), "1234,56");
});
test("Excel text formula injection and delimiters are sanitized", () => {
  for (const text of ["=1+1", "+SUM(A1)", "-cmd", "@formula", " \t=1"])
    assert.ok(formatCell(text).startsWith("'"));
  assert.equal(formatCell("router\tname\nline"), "router name line");
  assert.equal(formatCell(-35.5), "-35,5");
});
test("export validity gates and explicit incomplete status", () => {
  const r = exampleResult();
  r.validity = {
    valid: false,
    status: "invalid",
    reasons: ["network changed"],
  };
  assert.throws(() => tsvRow(r));
  assert.throws(() => tsvRow(r, true));
  r.validity.status = "incomplete";
  assert.throws(() => tsvRow(r));
  assert.ok(tsvRow(r, true).includes("incomplete"));
});
test("configuration rejects unsafe values and input", () => {
  assert.equal(validateConfig(structuredClone(config)).port, 3000);
  for (const mutate of [
    (c: any) => (c.port = 0),
    (c: any) => (c.speedtest.serverId = "12;rm"),
    (c: any) => (c.ping.intervalSeconds = 0.1),
    (c: any) => (c.ping.targets[0].host = "--help"),
    (c: any) => (c.networkQuality.timeoutSeconds = -1),
  ]) {
    const c = structuredClone(config);
    mutate(c);
    assert.throws(() => validateConfig(c));
  }
  assert.throws(() => validateInput({ provider: "other" }));
  assert.throws(() =>
    validateInput({ provider: "a1", downloadMbps: NaN, uploadMbps: 20 }),
  );
});
test("network changes include route/interface and available SSID; absent SSID does not invent a change", () => {
  assert.equal(
    networkChanged(network, { ...network, gateway: "198.51.100.1" }),
    true,
  );
  assert.equal(networkChanged(network, { ...network, interface: "en1" }), true);
  assert.equal(networkChanged(network, { ...network, ssid: "Other" }), true);
  assert.equal(networkChanged(network, { ...network, ssid: null }), false);
});
test("process cancellation terminates children and drains registry", async () => {
  const manager = new ProcessManager(),
    controller = new AbortController();
  const promise = manager.run(
    process.execPath,
    ["-e", "setInterval(()=>{},1000)"],
    { signal: controller.signal, timeoutMs: 10000 },
  );
  assert.equal(manager.activeCount, 1);
  controller.abort();
  await assert.rejects(promise, /cancelled/);
  assert.equal(manager.activeCount, 0);
});
test("process timeout and shutdown cleanup", async () => {
  const manager = new ProcessManager();
  await assert.rejects(
    manager.run(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
      timeoutMs: 30,
    }),
    /timed out/,
  );
  assert.equal(manager.activeCount, 0);
  const promise = manager.run(
    process.execPath,
    ["-e", "setInterval(()=>{},1000)"],
    { timeoutMs: 5000 },
  );
  manager.stopAll();
  await assert.rejects(promise, /failed/);
  assert.equal(manager.activeCount, 0);
});
test("cancelled delay stops promptly", async () => {
  const c = new AbortController();
  const p = abortableDelay(10000, c.signal);
  c.abort();
  await assert.rejects(p, /cancelled/);
});
test("runner locks concurrent starts, freezes metadata and retains cancelled result", async () => {
  const c = structuredClone(config);
  c.speedtest.serverId = 123;
  const runner = new MeasurementRunner(
    new ProcessManager(),
    async () => network,
    async () => ({ ready: true, versions: {}, issues: [] }),
    async () => async () => {},
    async () => {},
  );
  const input = {
    provider: "magenta" as const,
    downloadMbps: 100,
    uploadMbps: 20,
  };
  const complete = new Promise<void>((resolve) =>
    runner.subscribe(({ result }) => {
      if (result.metadata.endedAt) resolve();
    }),
  );
  runner.start(input, c);
  input.downloadMbps = 400;
  assert.equal(runner.result!.metadata.tariffDownloadMbps, 100);
  assert.throws(() => runner.start(input, c), /already running/);
  runner.cancel();
  await complete;
  assert.equal(runner.running, false);
  assert.equal(runner.result!.validity.valid, false);
  assert.equal(runner.result!.validity.status, "cancelled");
});
test("runner invalidates a changed network before bandwidth tests", async () => {
  const c = structuredClone(config);
  c.speedtest.serverId = 123;
  let calls = 0;
  const runner = new MeasurementRunner(
    new ProcessManager(),
    async () => ({
      ...network,
      gateway: ++calls > 1 ? "198.51.100.1" : network.gateway,
    }),
    async () => ({ ready: true, versions: {}, issues: [] }),
    async () => async () => {},
    async () => {},
  );
  const complete = new Promise<void>((resolve) =>
    runner.subscribe(({ result }) => {
      if (result.metadata.endedAt) resolve();
    }),
  );
  runner.start({ provider: "magenta", downloadMbps: 100, uploadMbps: 20 }, c);
  await complete;
  assert.equal(runner.result!.validity.status, "invalid");
  assert.equal(runner.result!.ookla, null);
});
test("local API rejects hostile hosts, origins and tokenless mutation", async () => {
  const { app } = createApp(config);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const port = (server.address() as { port: number }).port;
  const query = (
    path: string,
    method = "GET",
    headers: Record<string, string> = {},
  ) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(
        { hostname: "127.0.0.1", port, path, method, headers },
        (res) => {
          let body = "";
          res.on("data", (data) => (body += data));
          res.on("end", () => resolve({ status: res.statusCode!, body }));
        },
      );
      req.on("error", reject);
      req.end(method === "POST" ? "{}" : undefined);
    });
  const headers = { host: `localhost:${config.port}` };
  try {
    assert.equal((await query("/api/state")).status, 403);
    const response = await query("/api/state", "GET", headers);
    assert.equal(response.status, 200);
    assert.ok(JSON.parse(response.body).token);
    assert.equal(
      (
        await query("/api/start", "POST", {
          ...headers,
          "content-type": "application/json",
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await query("/api/state", "GET", {
          ...headers,
          origin: "https://evil.example",
        })
      ).status,
      403,
    );
    assert.equal(
      (await query("/api/export/headers", "GET", headers)).status,
      200,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("full runner uses sequential phases, shared parsers and export", async () => {
  const commands: string[] = [];
  class FakeManager extends ProcessManager {
    override async run(
      command: string,
      args: string[],
      options: import("../src/measurement/process.js").CommandOptions = {},
    ) {
      commands.push(command);
      let stdout = "";
      if (command === "/sbin/ping") {
        await new Promise((resolve) => setTimeout(resolve, 25));
        stdout =
          "64 bytes to x: icmp_seq=0\n64 bytes from x: icmp_seq=0 ttl=58 time=20 ms\n1 packets transmitted, 1 packets received";
        stdout.split("\n").forEach((line) => options.onLine?.(line));
      } else if (command === "speedtest") {
        await new Promise((resolve) => setTimeout(resolve, 40));
        stdout = JSON.stringify(ooklaExample);
      } else if (command === "/usr/bin/networkQuality")
        stdout = JSON.stringify(nqExample);
      else throw new Error("Unexpected tool");
      return { stdout, stderr: "", code: 0, durationSeconds: 5 };
    }
  }
  const c = structuredClone(config);
  c.speedtest.serverId = 123;
  c.cooldownSeconds = 0;
  c.ping.idleDurationSeconds = 1;
  const signalChecks: boolean[] = [];
  const runner = new MeasurementRunner(
    new FakeManager(),
    async (_manager, _signal, includeWifiSignal) => {
      signalChecks.push(includeWifiSignal ?? true);
      return { ...network, rssiDbm: includeWifiSignal ? -53 : null };
    },
    async () => ({ ready: true, versions: { macOS: "fixture" }, issues: [] }),
    async () => async () => {},
    async () => {},
  );
  const complete = new Promise<void>((resolve) =>
    runner.subscribe(({ result }) => {
      if (result.metadata.endedAt) resolve();
    }),
  );
  runner.start({ provider: "drei", downloadMbps: 150, uploadMbps: 30 }, c);
  await complete;
  const r = runner.result!;
  assert.equal(r.validity.status, "successful");
  assert.equal(r.validity.valid, true);
  assert.ok(r.phases.every((p) => p.status === "completed"));
  assert.equal(r.idlePing.length, 3);
  assert.equal(r.loadedPing.length, 3);
  assert.equal(r.networkChecks.length, 11);
  assert.deepEqual(signalChecks, [true, ...Array(10).fill(false)]);
  assert.equal(r.network?.rssiDbm, -53);
  assert.equal(tsvRow(r).split("\t")[9], "-53");
  assert.ok(commands.indexOf("speedtest") >= 3);
  assert.ok(
    commands.indexOf("/usr/bin/networkQuality") > commands.indexOf("speedtest"),
  );
  assert.equal(r.ookla!.downloadMbps, 100);
  assert.equal(r.comparisons[0]!.medianIncreaseMs, 0);
  assert.equal(tsvRow(r).split("\t").length, columns.length);
});

test("temporary lock prevents overlapping processes and releases", async () => {
  const { acquireMeasurementLock } = await import("../src/measurement/lock.js");
  const root = await mkdtemp(join(tmpdir(), "monitor-lock-test-"));
  const path = join(root, "measurement.lock");
  try {
    const release = await acquireMeasurementLock(path);
    try {
      await assert.rejects(acquireMeasurementLock(path), /already running/);
    } finally {
      await release();
    }
    const next = await acquireMeasurementLock(path);
    await next();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("SSE provides initial state and receives measurement updates", async () => {
  const runner = new MeasurementRunner(
    new ProcessManager(),
    async () => network,
    async () => ({ ready: false, versions: {}, issues: ["Test fixture"] }),
    async () => async () => {},
    async () => {},
  );
  const c = structuredClone(config);
  c.speedtest.serverId = 123;
  const { app } = createApp(c, runner);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("SSE test timed out")),
      2000,
    );
    const req = request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/api/events",
        headers: { host: `localhost:${c.port}` },
      },
      (res) => {
        assert.ok(res.headers["content-type"]?.startsWith("text/event-stream"));
        let chunks = "";
        let started = false;
        res.on("data", (data) => {
          chunks += data.toString();
          if (!started && chunks.includes('"result":null')) {
            started = true;
            runner.start(
              { provider: "magenta", downloadMbps: 100, uploadMbps: 20 },
              c,
            );
          }
          if (chunks.includes('"status":"failed"')) {
            clearTimeout(timer);
            req.destroy();
            resolve();
          }
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

test("captured 60-packet Cloudflare run matches real macOS summary", async () => {
  const p = parsePing(await fixture("ping-cloudflare-macos.txt"));
  assert.equal(p.stats.sent, 60);
  assert.equal(p.stats.received, 60);
  assert.equal(p.stats.lost, 0);
  assert.equal(p.samples.length, 60);
  assert.ok(Math.abs(p.stats.averageMs! - 26.915816666666665) < 1e-10);
  assert.ok(Math.abs(p.stats.p95Ms! - 55.22675) < 1e-10);
  assert.equal(p.warnings.length, 0);
});

test("Ookla structured progress has explicit units and final-result parsing", () => {
  const download = JSON.stringify({
    type: "download",
    download: { bandwidth: 12500000, progress: 0.4 },
  });
  const upload = JSON.stringify({
    type: "upload",
    upload: { bandwidth: 2500000, progress: 0.8 },
  });
  assert.deepEqual(parseOoklaProgress(download), { downloadMbps: 100 });
  assert.deepEqual(parseOoklaProgress(upload), { uploadMbps: 20 });
  assert.equal(parseOoklaProgress('{"type":"download"}'), null);
  assert.equal(parseOoklaProgress("not JSON"), null);
  const stream = [download, upload, JSON.stringify(ooklaExample)].join("\n");
  assert.equal(parseOokla(stream, 123, 20).downloadMbps, 100);
  assert.throws(() => parseOokla(download, 123, 20), /final result/);
  assert.throws(
    () =>
      parseOokla([stream, JSON.stringify(ooklaExample)].join("\n"), 123, 20),
    /invalid or incomplete/,
  );
});

test("captured official Ookla macOS result verifies real bandwidth and loaded latency fields", async () => {
  const raw = await fixture("ookla-macos.json");
  const value = JSON.parse(raw);
  const r = parseOokla(raw, 73500, 27.409);
  assert.equal(value.download.bandwidth, 10742501);
  assert.equal(r.downloadMbps, 85.940008);
  assert.equal(r.uploadMbps, 20.788152);
  assert.equal(r.downloadLatencyMs, 252.144);
  assert.equal(r.uploadLatencyMs, 47.225);
  assert.equal(r.serverName, "Energie AG");
  assert.equal(r.downloadedBytes, 110647704);
});

test("captured networkQuality macOS result verifies real bit/s and RPM fields", async () => {
  const r = parseNetworkQuality(
    await fixture("network-quality-macos.json"),
    20.309,
  );
  assert.equal(r.downloadMbps, 78.6646);
  assert.equal(r.uploadMbps, 37.895476);
  assert.equal(r.responsivenessRpm, 110.92557525634766);
  assert.equal(r.loadedLatencyMs, 60000 / 110.92557525634766);
  assert.equal(r.classification, null);
  assert.equal(r.downloadAccuracy, null);
  assert.equal(r.endpoint, "defra1-edge-fx-033.aaplimg.com");
});

test("captured Ookla structured progress stream matches real SSE speeds and final result", async () => {
  const raw = await fixture("ookla-progress-macos.jsonl");
  const records = raw
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(
    records.filter((record) => record.type === "download").length,
    15,
  );
  assert.equal(records.filter((record) => record.type === "upload").length, 16);
  assert.equal(
    parseOoklaProgress(JSON.stringify(records[0]))!.downloadMbps,
    54.417272,
  );
  const result = parseOokla(raw, 73500, 33);
  assert.equal(result.downloadMbps, 99.652224);
  assert.equal(result.uploadMbps, 10.121512);
});
