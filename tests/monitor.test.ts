import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { LatencyMonitor, updateIssue } from "../src/measurement/monitor.js";
import {
  monitorConfig,
  type MonitorSegment,
} from "../src/measurement/monitor-types.js";
import {
  chartSeries,
  monitorStatistics,
  assessSegment,
  aroundIssue,
} from "../src/measurement/monitor-stats.js";
import {
  elapsedSeconds,
  timestamp,
  type monitorProbe,
} from "../src/measurement/ping.js";
import { statistics } from "../src/measurement/statistics.js";
import {
  exportJson,
  MeasurementStore,
  filterResults,
} from "../src/history/store.js";
import {
  isLatencyMonitor,
  type NetworkInfo,
  type PingSample,
} from "../src/types.js";
import { loadBaseConfig } from "../src/config.js";
import { decodeImport } from "../src/history/import.js";
import { historyCsv } from "../src/export/tsv.js";
import { monitorCsv } from "../src/export/monitor-csv.js";

const base = await loadBaseConfig();
const options = {
  durationMinutes: null,
  intervalSeconds: 2,
  initialActivity: "Normal usage",
  note: "Coffee; then Teams",
} as const;
const working: NetworkInfo = {
  interface: "en0",
  gateway: "192.0.2.1",
  ssid: "Example",
  connectionType: "Wi-Fi",
  rssiDbm: -55,
  warnings: [],
};
const input = { provider: "a1", downloadMbps: 100, uploadMbps: 20 } as const;

async function fixture(work: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "monitor-test-"));
  try {
    await work(directory);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

function fakeProbe(
  started: string[],
  terminated: string[],
): typeof monitorProbe {
  return (_manager, target, _interval, _timeout, origin, signal) => {
    const startedSeconds = elapsedSeconds(origin);
    started.push(target.host);
    let resolve!: () => void;
    const done = new Promise<void>((r) => {
      resolve = r;
    });
    signal.addEventListener(
      "abort",
      () => {
        terminated.push(target.host);
        resolve();
      },
      { once: true },
    );
    const snapshot = () => {
      const samples: PingSample[] = [
        {
          sequence: 0,
          timeSeconds: startedSeconds,
          receivedAtSeconds: startedSeconds + 0.001,
          sentAt: timestamp(origin, startedSeconds),
          receivedAt: timestamp(origin, startedSeconds + 0.001),
          latencyMs: 1.25,
          reportedRttMs: 1.25,
        } as PingSample,
      ];
      return {
        id: target.id,
        host: target.host,
        raw: "native request and reply\n",
        timeOrigin: new Date(origin.epoch).toISOString(),
        warnings: [],
        stats: statistics(samples),
        samples,
      };
    };
    return {
      snapshot,
      done,
      started: startedSeconds,
      get ended() {
        return elapsedSeconds(origin);
      },
    };
  };
}

test("monitor configuration accepts all supported activities and rejects unknown timings", () => {
  assert.deepEqual(monitorConfig(options), options);
  assert.throws(() => monitorConfig({ ...options, intervalSeconds: 3 }));
  assert.throws(() => monitorConfig({ ...options, durationMinutes: 1 }));
  assert.throws(() => monitorConfig({ ...options, initialActivity: "Bogus" }));
});

test("monitor survives a gateway/interface change and an outage, retaining annotations and both exports", async () => {
  await fixture(async (directory) => {
    const config = {
      ...base,
      measurementsDirectory: directory,
      ping: { ...base.ping, responseTimeoutMs: 5 },
    };
    const started: string[] = [],
      terminated: string[] = [];
    const snapshots = [
      working,
      {
        ...working,
        interface: null,
        ssid: null,
        gateway: null,
        connectionType: null,
      },
      {
        ...working,
        interface: "en5",
        gateway: "192.0.2.2",
        ssid: "Changed",
        rssiDbm: -60,
      },
    ];
    let i = 0;
    const monitor = new LatencyMonitor(
      undefined,
      async () => snapshots[Math.min(i++, 2)]!,
      fakeProbe(started, terminated),
      async () => async () => {},
      5,
      0,
    );
    monitor.start(input, options, config);
    assert.throws(
      () => monitor.start(input, options, config),
      /already running/,
    );
    const issue = monitor.markIssue();
    monitor.changeActivity("Teams meeting");
    monitor.editIssue(issue.id, "Audio interruption", "A note");
    for (let n = 0; n < 40 && !started.includes("192.0.2.2"); n++)
      await delay(5);
    assert.equal(monitor.view(60)?.activity, "Teams meeting");
    await monitor.stop();
    const store = new MeasurementStore(config);
    const r = (await store.load()).records[0]?.result;
    assert.ok(r && isLatencyMonitor(r));
    assert.equal(r.validity.status, "successful");
    assert.equal(r.issues[0]?.at, issue.at);
    assert.equal(r.issues[0]?.activity, "Normal usage");
    assert.equal(r.issues[0]?.category, "Audio interruption");
    assert.ok(r.events.some((e) => e.kind === "disconnected"));
    assert.ok(r.events.some((e) => e.kind === "reconnected"));
    assert.ok(r.networkPeriods.some((p) => p.attribution === "changed"));
    assert.deepEqual(
      r.segments.filter((s) => s.id === "router").map((s) => s.host),
      ["192.0.2.1", "192.0.2.2"],
    );
    assert.equal(r.segments.filter((s) => s.id === "google").length, 1);
    assert.equal(new Set(r.segments.map((s) => s.timeOrigin)).size, 1);
    assert.equal(terminated.length, started.length);
    assert.ok(aroundIssue(r, issue.id).samples.length);
    assert.match(monitorCsv([r]), /1,25/);
    assert.match(monitorCsv([r]), /"Coffee; then Teams"/);
    const imported = await decodeImport({
      text: "Provider\tDate\tTime\tMeasurement status\na1\t03.12.2026\t12:00:00\tsuccessful",
    });
    const q = imported.candidates[0]!.result!;
    assert.ok(!isLatencyMonitor(q));
    await store.save([q]);
    const combined = (await store.load()).records.map((row) => row.result);
    assert.equal(
      filterResults(combined, { type: "latency-monitor" }).length,
      1,
    );
    assert.equal(filterResults(combined, { type: "quality-test" }).length, 1);
    assert.ok(!historyCsv([q]).includes("Manual issues"));
    const backup = await decodeImport({
      filename: "backup.json",
      text: JSON.stringify(exportJson(combined)),
    });
    assert.deepEqual(
      backup.candidates.map((c) => c.result),
      combined,
    );
    await store.editMonitor(r.metadata.id, (result) =>
      updateIssue(result.issues[0], "Gaming lag", "Edits after save"),
    );
    const edited = (await store.load()).records
      .map((row) => row.result)
      .find(isLatencyMonitor);
    assert.equal(edited?.issues[0]?.at, issue.at);
    assert.equal(edited?.issues[0]?.note, "Edits after save");
  });
});

test("monitor automatic deadline and cancellation both stop every probe", async () => {
  await fixture(async (directory) => {
    const config = {
      ...base,
      measurementsDirectory: directory,
      ping: { ...base.ping, responseTimeoutMs: 1 },
    };
    const started: string[] = [],
      terminated: string[] = [];
    const monitor = new LatencyMonitor(
      undefined,
      async () => working,
      fakeProbe(started, terminated),
      async () => async () => {},
      5,
    );
    // Scale down the timer without using real five-minute waits. Validation is tested separately.
    monitor.start(
      input,
      { ...options, durationMinutes: (60 / 60000) as 5 },
      config,
    );
    for (let n = 0; n < 45 && monitor.active; n++) await delay(5);
    assert.equal(monitor.result?.termination, "duration");
    assert.equal(monitor.result?.metadata.durationSeconds, 0.06);
    assert.equal(started.length, terminated.length);
    monitor.start(input, options, config);
    for (let n = 0; n < 20 && started.length < 6; n++) await delay(5);
    await monitor.stop("cancelled");
    assert.equal(monitor.result?.validity.status, "cancelled");
    assert.equal(started.length, terminated.length);
  });
});

test("atomic checkpoints recover a marked interrupted session with raw data", async () => {
  await fixture(async (directory) => {
    const config = {
      ...base,
      measurementsDirectory: directory,
      ping: { ...base.ping, responseTimeoutMs: 1 },
    };
    const monitor = new LatencyMonitor(
      undefined,
      async () => working,
      fakeProbe([], []),
      async () => async () => {},
      5,
    );
    monitor.start(input, options, config);
    for (let n = 0; n < 20 && !monitor.view(60)?.statistics.cloudflare; n++)
      await delay(5);
    const id = monitor.result!.metadata.id;
    const running = monitor.currentForIssue(id)!;
    assert.equal(running.validity.status, "running");
    await monitor.stop("cancelled");
    // Simulate process death in a different directory without publishing a final file.
    await fixture(async (targetDir) => {
      const store = new MeasurementStore({
        ...config,
        measurementsDirectory: targetDir,
      });
      await store.checkpoint(running, 1);
      assert.equal((await store.load()).records.length, 0);
      assert.deepEqual(await store.recoverMonitors(), []);
      const r = (await store.load()).records[0]!.result;
      assert.ok(isLatencyMonitor(r));
      assert.equal(r.validity.status, "interrupted");
      assert.deepEqual(r.segments, running.segments);
      assert.deepEqual(await store.recoverMonitors(), []);
    });
  });
});

test("chart sampling stays bounded across a workday and retains spikes and loss", () => {
  const samples = Array.from({ length: 28800 }, (_, sequence) => ({
    sequence,
    timeSeconds: sequence,
    latencyMs: sequence === 8400 ? 550 : sequence === 8401 ? null : 10,
    receivedAtSeconds: null,
  }));
  const segment = {
    id: "cloudflare",
    endedSeconds: 28800,
    samples,
  } as MonitorSegment;
  const points = chartSeries([segment], 0, 28800)[1]!.points;
  assert.ok(points.length <= 560);
  assert.ok(points.some((p) => p[1] === 550));
  assert.ok(points.some((p) => p[1] === null));
  const stats = monitorStatistics([segment], 1, 28800).cloudflare!;
  assert.equal(stats.spikes500, 1);
  assert.equal(stats.overPercent[500], 100 / 28799);
  assert.equal(stats.lossPercent, 100 / 28800);
  assert.equal(stats.longestLossSeconds, 1);
  assert.equal(stats.lossesPerHour, 0.125);
});

test("sleep gaps and local process failures are distinct from network loss", () => {
  const segment = {
    id: "cloudflare",
    endedSeconds: 20,
    processError: "sendto",
    samples: [1, 6, 19].map((t, sequence) => ({
      sequence,
      timeSeconds: t,
      latencyMs: null,
      receivedAtSeconds: null,
    })),
  } as MonitorSegment;
  const partial = {
    metadata: { methodology: base },
    events: [{ kind: "sleep-gap", sinceSeconds: 5, seconds: 10 }],
  } as Parameters<typeof assessSegment>[1];
  const assessed = assessSegment(segment, partial);
  assert.deepEqual(
    assessed.map((s) => s.monitorExclusion),
    [undefined, "sleep-gap", "process-error"],
  );
  const stats = monitorStatistics(
    [{ ...segment, samples: assessed }],
    1,
    20,
  ).cloudflare;
  assert.equal(stats?.sent, 1);
  assert.equal(stats?.lost, 1);
  assert.equal(stats?.excludedSamples, 2);
});

test("SSE clients reconnect to one live session and quality mode cannot start alongside it", async () => {
  await fixture(async (directory) => {
    const { createApp } = await import("../src/server/app.js");
    const { request } = await import("node:http");
    const config = {
      ...base,
      measurementsDirectory: directory,
      ping: { ...base.ping, responseTimeoutMs: 1 },
    };
    const monitor = new LatencyMonitor(
      undefined,
      async () => working,
      fakeProbe([], []),
      async () => async () => {},
      5,
    );
    const { app, shutdown } = createApp(config, undefined, monitor);
    function exchange(
      port: number,
      path: string,
      method = "GET",
      token?: string,
      body?: unknown,
    ) {
      return new Promise<{ code: number; data: any }>((resolve, reject) => {
        const headers: Record<string, string> = {
          host: `localhost:${config.port}`,
        };
        if (token)
          Object.assign(headers, {
            "content-type": "application/json",
            "x-monitor-token": token,
          });
        const client = request(
          { hostname: "127.0.0.1", port, path, method, headers },
          (response) => {
            let text = "";
            response.on("data", (chunk) => {
              text += chunk;
              if (path.startsWith("/api/events") && text.includes("\n\n")) {
                resolve({
                  code: response.statusCode!,
                  data: JSON.parse(text.split("\n")[0]!.slice(6)),
                });
                client.destroy();
              }
            });
            response.on("end", () => {
              if (!path.startsWith("/api/events"))
                resolve({ code: response.statusCode!, data: JSON.parse(text) });
            });
          },
        );
        client.on("error", reject);
        client.end(body === undefined ? undefined : JSON.stringify(body));
      });
    }
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const {
        data: { token },
      } = await exchange(port, "/api/state");
      const start = await exchange(port, "/api/monitor/start", "POST", token, {
        ...input,
        monitor: options,
      });
      assert.equal(start.code, 202);
      assert.equal(
        (await exchange(port, "/api/start", "POST", token, input)).code,
        409,
      );
      assert.equal(
        (await exchange(port, "/api/batch/start", "POST", token, {})).code,
        409,
      );
      const first = await exchange(port, "/api/events?monitorRange=60");
      const activity = await exchange(
        port,
        "/api/monitor/activity",
        "POST",
        token,
        { activity: "Gaming" },
      );
      assert.equal(activity.code, 200);
      const second = await exchange(port, "/api/events?monitorRange=300");
      assert.equal(second.data.monitor.id, first.data.monitor.id);
      assert.equal(second.data.monitor.activity, "Gaming");
      assert.equal(second.data.monitor.range, 300);
      assert.equal(second.data.monitor.segments, undefined);
      assert.equal(
        (await exchange(port, "/api/monitor/stop", "POST", token, {})).code,
        200,
      );
    } finally {
      await shutdown();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
