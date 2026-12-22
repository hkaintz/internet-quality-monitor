import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config.js";
import { historyCsv, columns, tsvHeaders, tsvRow } from "../src/export/tsv.js";
import {
  decodeImport,
  legacyTimestamp,
  previewImport,
} from "../src/history/import.js";
import {
  MeasurementStore,
  exportJson,
  filterResults,
  prepareResult,
} from "../src/history/store.js";
import { MeasurementRunner } from "../src/measurement/runner.js";
import { createApp } from "../src/server/app.js";
import {
  isLatencyMonitor,
  type MeasurementResult,
  type Config,
  type Result,
} from "../src/types.js";

function quality(record: MeasurementResult | undefined): Result {
  assert.ok(record && !isLatencyMonitor(record));
  return record;
}

const config = await loadConfig();
const xlsx = await readFile(
  new URL("../../tests/fixtures/history-anonymous.xlsx", import.meta.url),
);
const legacy =
  "Provider\tDate\tTime\tTariff download Mbps\tTariff upload Mbps\tOokla Download Mbps\tOokla Upload Mbps\tIdle cloudflare Packet loss %\tMeasurement status\nmagenta\t03.12.2026\t12:00:00\t100\t20\t24,1234567\t\t0\tsuccessful";
const getLegacy = async () =>
  quality((await decodeImport({ text: legacy })).candidates[0]?.result);
async function withStore(
  work: (directory: string, store: MeasurementStore) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), "monitor-history-"));
  try {
    await work(
      directory,
      new MeasurementStore({ ...config, measurementsDirectory: directory }),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("Excel worksheet selection, reordered fields, native Excel dates, blanks and zero", async () => {
  const payload = {
    filename: "anonymous.xlsx",
    base64: xlsx.toString("base64"),
  };
  assert.deepEqual((await decodeImport(payload)).sheets, [
    "Notes",
    "Measurements",
  ]);
  const decoded = await decodeImport({ ...payload, sheet: "Measurements" });
  assert.deepEqual(decoded.unknownColumns, ["unknown column"]);
  const r = quality(decoded.candidates[0]?.result);
  assert.equal(r.metadata.startedAt, "2026-12-02T11:00:00.000Z");
  assert.equal(r.ookla?.downloadMbps, 100.125);
  assert.equal(r.ookla?.uploadMbps, null);
  assert.equal(r.idlePing[0]?.stats.lossPercent, 0);
  assert.deepEqual(r.idlePing[0]?.samples, []);
  assert.equal(r.rawTools, null);
  assert.equal(r.provenance?.source, "excel");
});

test("Vienna summer, winter and DST ambiguity are deterministic", () => {
  assert.equal(
    legacyTimestamp("03.12.2026", "12:00:00").iso,
    "2026-12-03T11:00:00.000Z",
  );
  assert.equal(
    legacyTimestamp("03.07.2026", "12:00:00").iso,
    "2026-07-03T10:00:00.000Z",
  );
  assert.ok(legacyTimestamp("25.10.2026", "02:30:00").warning);
  assert.throws(() => legacyTimestamp("29.03.2026", "02:30:00"));
});

test("every available legacy TSV metric round trips by header", async () => {
  const text =
    tsvHeaders() +
    "\n" +
    columns
      .map((c) => {
        if (c.header === "Date") return "03.12.2026";
        if (c.header === "Time") return "12:00:00";
        if (c.header === "Provider") return "drei";
        if (c.header === "Measurement status") return "successful";
        return c.kind === "number" ? "1,25" : "Example";
      })
      .join("\t");
  const imported = quality(
    (await decodeImport({ text })).candidates[0]?.result,
  );
  assert.equal(tsvRow(imported), text.split("\n")[1]);
});

test("CSV escaping and full precision, TSV duplicates, conflicts and invalid rows", async () => {
  const legacyRecord = await getLegacy();
  legacyRecord.warnings = ['Note; "quoted"'];
  const csv = historyCsv([legacyRecord]);
  assert.ok(csv.startsWith("\uFEFF"));
  assert.match(csv, /"Note; ""quoted"""/);
  assert.match(csv, /24,1234567/);
  const c = quality(
    (await decodeImport({ filename: "history.csv", text: csv })).candidates[0]
      ?.result,
  );
  assert.equal(c.metadata.id, legacyRecord.metadata.id);
  assert.equal(c.ookla?.downloadMbps, legacyRecord.ookla?.downloadMbps);
  assert.deepEqual(c.warnings, legacyRecord.warnings);
  const rows = (
    await decodeImport({
      text:
        legacy +
        "\n" +
        legacy.split("\n")[1] +
        "\n" +
        legacy.split("\n")[1]!.replace("24,1234567", "30") +
        "\n" +
        legacy.split("\n")[1]!.replace("magenta", "unknown"),
    })
  ).candidates;
  assert.deepEqual(
    previewImport(rows, []).map((row) => row.status),
    ["new", "duplicate", "conflict", "invalid"],
  );
});

test("atomic storage, restart, filtering, failures, corrupt/unsupported files and deletion", async () => {
  await withStore(async (directory, store) => {
    const row = await getLegacy();
    const failed = structuredClone(row);
    delete failed.provenance;
    failed.metadata.id = "native-failed";
    failed.validity = {
      valid: false,
      status: "failed",
      reasons: ["Example failure"],
    };
    failed.errors = ["Example failure"];
    assert.deepEqual(
      (await store.save([row, failed])).map((r) => r.status),
      ["new", "conflict"],
    );
    failed.metadata.startedAt = "2026-12-03T11:01:00Z";
    assert.equal((await store.save([failed]))[0]?.status, "new");
    assert.equal((await store.save([row]))[0]?.status, "duplicate");
    const files = await readdir(directory);
    assert.equal(files.length, 2);
    assert.ok(
      files.every((f) => f.includes("magenta_100-20") && f.endsWith(".json")),
    );
    assert.equal((await stat(join(directory, files[0]!))).mode & 0o777, 0o600);
    const changed = structuredClone(row);
    changed.ookla!.downloadMbps = 90;
    assert.equal((await store.save([changed]))[0]?.status, "conflict");
    const restarted = new MeasurementStore({
      ...config,
      measurementsDirectory: directory,
    });
    await writeFile(join(directory, "broken.json"), "{");
    await writeFile(
      join(directory, "future.json"),
      JSON.stringify({ ...row, schemaVersion: 50 }),
    );
    const loaded = await restarted.load();
    assert.equal(loaded.warnings.length, 2);
    assert.equal(loaded.records[0]?.result.metadata.id, "native-failed");
    assert.equal(
      filterResults(
        loaded.records.map((r) => r.result),
        { tariff: "100/20", status: "failed" },
      ).length,
      1,
    );
    await restarted.delete(row.metadata.id);
    assert.equal((await restarted.load()).records.length, 1);
  });
});

test("Today uses the measurement start date in Vienna and combines with other filters", async () => {
  const row = await getLegacy();
  const at = (startedAt: string) => ({
    ...row,
    metadata: { ...row.metadata, startedAt },
  });
  const before = at("2026-07-14T21:59:59.999Z");
  const start = at("2026-07-15T00:00:00.000+02:00");
  const end = at("2026-07-15T21:59:59.999Z");
  const after = at("2026-07-15T22:00:00.000Z");
  const now = new Date("2026-07-15T08:00:00Z");
  const rows = [before, start, end, after];

  assert.deepEqual(
    filterResults(rows, { date: "today", provider: "magenta" }, now),
    [start, end],
  );
  assert.deepEqual(
    filterResults(rows, { date: "today", provider: "a1" }, now),
    [],
  );
  assert.deepEqual(filterResults(rows, {}, now), rows);
});

test("From time is inclusive in Vienna and combines with Today", async () => {
  const row = await getLegacy();
  const at = (startedAt: string) => ({
    ...row,
    metadata: { ...row.metadata, startedAt },
  });
  const before = at("2026-07-14T20:59:59.999Z");
  const start = at("2026-07-14T21:00:00.000Z");
  const midnight = at("2026-07-14T22:00:00.000Z");
  const winter = at("2026-12-14T22:00:00.000Z");
  const rows = [before, start, midnight, winter];
  const now = new Date("2026-07-14T21:30:00Z");

  assert.deepEqual(filterResults(rows, { fromTime: "23:00" }, now), [start, winter]);
  assert.deepEqual(filterResults(rows, { date: "today", fromTime: "23:00" }, now), [start]);
  assert.deepEqual(filterResults(rows, { fromTime: "00:00" }, now), rows);
  assert.deepEqual(filterResults(rows, { fromTime: "24:00" }, now), rows);
});

test("JSON single and collection backups preserve IDs, raw samples, phases and numeric precision", async () => {
  await withStore(async (_directory, first) =>
    withStore(async (_dir, second) => {
      const row = await getLegacy();
      const native = structuredClone(row);
      delete native.provenance;
      native.metadata.id = "native-run";
      native.metadata.startedAt = "2026-12-03T11:04:00.123Z";
      native.phases = [
        {
          id: "idle",
          label: "Idle",
          status: "completed",
          startedAt: native.metadata.startedAt,
          endedAt: "2026-12-03T11:05:00Z",
        },
      ];
      native.idlePing[0]!.samples = [
        {
          sequence: 0,
          timeSeconds: 0.01,
          latencyMs: null,
          receivedAtSeconds: null,
          sentAt: "2026-12-03T11:04:00.133Z",
          receivedAt: null,
        },
      ];
      native.rawTools = {
        ookla:
          '{"interface":{"externalIp":"192.0.2.1"},"authToken":"private","download":{"bandwidth":100}}\n',
      };
      await first.save([row, native]);
      const expected = (await first.load()).records.map((r) => r.result);
      const backup = JSON.stringify(exportJson(expected));
      assert.doesNotMatch(backup, /authToken|192\.0\.2\.1/);
      const decoded = await decodeImport({
        filename: "backup.json",
        text: backup,
      });
      assert.equal(decoded.candidates.length, 2);
      await second.save(decoded.candidates.map((c) => c.result!));
      assert.deepEqual(
        (await second.load()).records.map((r) => r.result),
        expected,
      );
      assert.deepEqual(
        (
          await decodeImport({
            filename: "individual.json",
            text: JSON.stringify(expected[0]),
          })
        ).candidates[0]?.result,
        expected[0],
      );
      assert.throws(
        () => prepareResult({ ...native, schemaVersion: 2 }),
        /Unsupported/,
      );
    }),
  );
});

test("web import preview is read-only and confirmation persists across app restart", async () => {
  await withStore(async (directory, store) => {
    const c: Config = {
      ...config,
      measurementsDirectory: directory,
      port: 43219,
    };
    const start = async () => {
      const server = createApp(c, new MeasurementRunner()).app.listen(
        c.port,
        "127.0.0.1",
      );
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
      return server;
    };
    const base = `http://127.0.0.1:${c.port}/api/`;
    let server = await start();
    try {
      const { token } = (await (await fetch(base + "state")).json()) as {
        token: string;
      };
      const post = async (path: string, body: unknown) => {
        const response = await fetch(base + path, {
          method: "POST",
          headers: {
            "X-Monitor-Token": token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        });
        assert.equal(response.status, 200);
        return response.json() as Promise<any>;
      };
      const preview = await post("history/import/preview", {
        filename: "anonymous.xlsx",
        base64: xlsx.toString("base64"),
        sheet: "Measurements",
      });
      assert.equal(preview.rows[0].status, "new");
      assert.deepEqual((await store.load()).records, []);
      await post("history/import/confirm", { id: preview.id });
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server = await start();
      const backup = (await (
        await fetch(base + "history/download/json")
      ).json()) as { count: number; measurements: Result[] };
      assert.equal(backup.count, 1);
      assert.equal(backup.measurements[0]?.provenance?.source, "excel");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test("concurrent saves never replace a file or leave an unpublished temporary file", async () => {
  await withStore(async (directory, store) => {
    const row = await getLegacy();
    const outcomes = await Promise.all([store.save([row]), store.save([row])]);
    assert.deepEqual(
      outcomes
        .flat()
        .map((r) => r.status)
        .sort(),
      ["duplicate", "new"],
    );
    const files = await readdir(directory);
    assert.equal(files.length, 1);
    assert.match(files[0]!, /\.json$/);
    assert.deepEqual(
      JSON.parse(await readFile(join(directory, files[0]!), "utf8")),
      prepareResult(row),
    );
  });
});

test("graceful runner shutdown saves a cancelled measurement", async () => {
  await withStore(async (directory, store) => {
    const runner = new MeasurementRunner(
      undefined,
      undefined,
      undefined,
      async () => async () => {},
    );
    runner.start(
      { provider: "magenta", downloadMbps: 100, uploadMbps: 20 },
      {
        ...config,
        measurementsDirectory: directory,
        speedtest: { ...config.speedtest, serverId: 73500 },
      },
    );
    await runner.shutdown();
    assert.equal(
      (await store.load()).records[0]?.result.validity.status,
      "cancelled",
    );
  });
});

test("version 2 timing and full session survive backup restore beside unmodified legacy timings", async () => {
  const historical = await getLegacy();
  delete historical.provenance;
  historical.metadata.id = "legacy-timing";
  historical.idlePing[0]!.samples = [
    {
      sequence: 0,
      timeSeconds: 1,
      receivedAtSeconds: 1,
      latencyMs: 500.859,
      sentAt: "2026-12-03T11:00:01.000Z",
      receivedAt: "2026-12-03T11:00:01.000Z",
    },
  ];
  const current = structuredClone(historical);
  current.metadata.id = "new-timing";
  current.pingTimingVersion = 2;
  const ping = current.idlePing[0]!;
  ping.samples[0] = {
    sequence: 0,
    timeSeconds: null,
    receivedAtSeconds: null,
    latencyMs: null,
    sentAt: null,
    receivedAt: null,
    sentTimeSource: "unavailable",
    receivedTimeSource: "unavailable",
  };
  ping.session = {
    startedAt: "2026-12-03T11:00:00.001100Z",
    endedAt: "2026-12-03T11:00:03.100123Z",
    samples: ping.samples,
    stats: ping.stats,
    nativeSummary: null,
  };
  await withStore(async (_, store) => {
    const backup = exportJson([current, historical]);
    const decoded = await decodeImport({
      filename: "backup.json",
      text: JSON.stringify(backup),
    });
    assert.equal(decoded.candidates[0]?.result?.pingTimingVersion, 2);
    assert.deepEqual(
      quality(decoded.candidates[0]?.result).idlePing[0]?.session,
      ping.session,
    );
    assert.deepEqual(decoded.candidates[1]?.result, prepareResult(historical));
    assert.equal(decoded.candidates[1]?.result?.pingTimingVersion, undefined);
    await store.save(decoded.candidates.map((c) => c.result!));
    assert.deepEqual(
      (await store.load()).records.find(
        (r) => r.result.metadata.id === current.metadata.id,
      )?.result,
      prepareResult(current),
    );
  });
});
