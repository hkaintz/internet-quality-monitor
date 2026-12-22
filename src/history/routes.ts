import express from "express";
import { randomUUID } from "node:crypto";
import { historyCsv } from "../export/tsv.js";
import {
  isLatencyMonitor,
  type Config,
  type MeasurementResult,
} from "../types.js";
import { monitorCsv } from "../export/monitor-csv.js";
import { monitorView, monitorRange } from "../measurement/monitor-view.js";
import { aroundIssue } from "../measurement/monitor-stats.js";
import { updateIssue } from "../measurement/monitor.js";
import { decodeImport, previewImport } from "./import.js";
import {
  MeasurementStore,
  exportJson,
  filterResults,
  tariff,
} from "./store.js";

export function historyRoutes(
  config: Config,
  recovery = Promise.resolve<string[]>([]),
) {
  const router = express.Router();
  const store = new MeasurementStore(config);
  let previewGeneration = 0;
  let pending:
    { id: string; expires: number; results: MeasurementResult[] } | undefined;

  router.post(
    "/import/preview",
    express.json({ limit: "256mb" }),
    async (req, res) => {
      const generation = ++previewGeneration;
      pending = undefined;
      const decoded = await decodeImport(req.body ?? {});
      const { records } = await store.load();
      const rows = previewImport(
        decoded.candidates,
        records.map((r) => r.result),
      );
      const results = decoded.candidates.flatMap((c, i) =>
        c.result && rows[i]?.status === "new" ? [c.result] : [],
      );
      if (generation !== previewGeneration)
        throw new Error("A newer import preview is already open.");
      if (results.length)
        pending = {
          id: randomUUID(),
          expires: Date.now() + 15 * 60_000,
          results,
        };
      res.json({
        id: pending?.id,
        sheets: decoded.sheets,
        unknownColumns: decoded.unknownColumns,
        detected: rows.length,
        valid: rows.filter((r) => r.status !== "invalid").length,
        rows: rows.map(({ status, warning, metadata, ookla }) => ({
          status,
          warning,
          provider: metadata?.provider,
          startedAt: metadata?.startedAt,
          tariff:
            metadata &&
            [metadata.tariffDownloadMbps, metadata.tariffUploadMbps].join("/"),
          ookla,
        })),
      });
    },
  );
  router.use(express.json({ limit: "8kb" }));
  router.post("/import/confirm", async (req, res) => {
    if (
      !pending ||
      pending.id !== req.body?.id ||
      Date.now() >= pending.expires
    )
      throw new Error("Import preview expired. Preview the file again.");
    const preview = pending;
    const outcomes = await store.save(preview.results);
    if (pending === preview) pending = undefined;
    res.json({ outcomes });
  });
  router.post("/import/cancel", (req, res) => {
    if (pending?.id === req.body?.id) pending = undefined;
    res.json({ ok: true });
  });
  router.get("/", async (req, res) => {
    const { records, warnings } = await store.load();
    const all = records.map((record) => record.result);
    const results = filterResults(all, req.query);
    res.json({
      tariffs: [...new Set(all.map(tariff))].sort(),
      warnings: [...warnings, ...(await recovery)],
      rows: results.map((r) => {
        if (isLatencyMonitor(r)) {
          const cloudflare = r.statistics.cloudflare;
          return {
            id: r.metadata.id,
            groupId: r.parallel?.groupId,
            startedAt: r.metadata.startedAt,
            provider: r.metadata.provider,
            tariff: tariff(r),
            status: r.validity.status,
            type: r.measurementType,
            duration: r.metadata.durationSeconds,
            activity: r.monitor.initialActivity,
            median: cloudflare?.medianMs,
            p95: cloudflare?.p95Ms,
            p99: cloudflare?.p99Ms,
            loss: cloudflare?.lossPercent,
            spikes: cloudflare?.spikes50,
            issues: r.issueCount,
            networkChanged:
              r.networkPeriods.some(
                (period) => period.attribution === "changed",
              ) ||
              r.events.some(
                (event) =>
                  event.kind === "disconnected" ||
                  /interface:|gateway:|ssid:|vpn:/.test(event.details),
              ),
          };
        }
        const idle = r.idlePing.find((p) => p.id === "cloudflare")?.stats;
        const loaded = r.loadedPing.find((p) => p.id === "cloudflare")?.stats;
        return {
          id: r.metadata.id,
          startedAt: r.metadata.startedAt,
          provider: r.metadata.provider,
          tariff: tariff(r),
          status: r.validity.status,
          source: r.provenance?.source,
          type: "quality-test",
          duration: r.metadata.durationSeconds,
          download: r.ookla?.downloadMbps,
          upload: r.ookla?.uploadMbps,
          median: idle?.medianMs,
          p95: idle?.p95Ms,
          loadedP95: loaded?.p95Ms,
          loss: idle?.lossPercent,
          rpm: r.networkQuality?.responsivenessRpm,
        };
      }),
    });
  });
  router.get("/download/:format", async (req, res) => {
    const { records, warnings } = await store.load();
    if (warnings.length)
      res.set("X-Measurement-Warnings", String(warnings.length));
    const results = filterResults(
      records.map((r) => r.result),
      req.query,
    );
    if (req.params.format === "json")
      res.attachment("measurement-history.json").json(exportJson(results));
    else if (req.params.format === "csv")
      res
        .attachment("measurement-history.csv")
        .type("text/csv")
        .send(historyCsv(results.filter((r) => !isLatencyMonitor(r))));
    else if (req.params.format === "latency-csv")
      res
        .attachment("measurement-history-latency.csv")
        .type("text/csv")
        .send(monitorCsv(results.filter(isLatencyMonitor)));
    else res.sendStatus(404);
  });
  router.get("/record", async (req, res) => {
    const { records } = await store.load();
    const entry = records.find((r) => r.result.metadata.id === req.query.id);
    if (!entry) throw new Error("Measurement not found.");
    res.json(entry.result);
  });
  router.get("/monitor", async (req, res) => {
    const { records } = await store.load();
    const result = records.find(
      (r) => r.result.metadata.id === req.query.id,
    )?.result;
    if (!result || !isLatencyMonitor(result))
      throw new Error("Monitoring session not found.");
    res.json(
      req.query.issue
        ? aroundIssue(result, String(req.query.issue))
        : monitorView(result, monitorRange(req.query.range)),
    );
  });
  router.post("/monitor/edit", async (req, res) => {
    await store.editMonitor(req.body?.measurementId, (result) => {
      updateIssue(
        result.issues.find((issue) => issue.id === req.body.id),
        req.body.category,
        req.body.note,
      );
    });
    res.json({ ok: true });
  });
  router.post("/delete", async (req, res) => {
    await store.delete(req.body?.id);
    res.json({ ok: true });
  });
  return router;
}
