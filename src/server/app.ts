import express from "express";
import { historyRoutes } from "../history/routes.js";
import { MeasurementStore, safeResult } from "../history/store.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isLatencyMonitor, type Config } from "../types.js";
import { validateInput, saveServerId } from "../config.js";
import { MeasurementBatch, type BatchStatus } from "../measurement/batch.js";
import { MeasurementRunner } from "../measurement/runner.js";
import { ProcessManager } from "../measurement/process.js";
import { detectNetwork } from "../measurement/network-info.js";
import { checkTools, listServers } from "../measurement/tools.js";
import { ParallelMonitor } from "../measurement/parallel-monitor.js";
import { buildComparison } from "../measurement/monitor-comparison.js";
import { LatencyMonitor } from "../measurement/monitor.js";
import { monitorConfig } from "../measurement/monitor-types.js";
import { monitorRange } from "../measurement/monitor-view.js";
import { aroundIssue } from "../measurement/monitor-stats.js";
import { tsvHeaders, tsvRow } from "../export/tsv.js";
export function createApp(
  initialConfig: Config,
  runner = new MeasurementRunner(),
  monitor = new LatencyMonitor(),
  parallel = new ParallelMonitor(),
) {
  const app = express();
  let config = initialConfig;
  const auxiliary = new ProcessManager();
  let setupBusy = false;
  const recovery = new MeasurementStore(config)
    .recoverMonitors()
    .catch(() => ["Monitoring checkpoints could not be checked."]);
  const batchListeners = new Set<(status: BatchStatus) => void>();
  const batch = new MeasurementBatch(runner, (status) => {
    for (const listener of batchListeners) listener(status);
  });
  const token = randomBytes(32).toString("hex");
  const origins = new Set([
    `http://localhost:${config.port}`,
    `http://127.0.0.1:${config.port}`,
  ]);
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    if (
      !origins.has(`http://${req.headers.host}`) ||
      (req.headers.origin && !origins.has(req.headers.origin)) ||
      req.headers["sec-fetch-site"] === "cross-site"
    ) {
      res.status(403).json({
        error: "Only the local application origin may access this server.",
      });
      return;
    }
    res.set({
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    });
    if (req.method !== "GET" && req.method !== "HEAD") {
      const supplied = Buffer.from(
        String(req.headers["x-monitor-token"] ?? ""),
      );
      if (
        supplied.length !== Buffer.byteLength(token) ||
        !timingSafeEqual(supplied, Buffer.from(token)) ||
        !req.is("application/json")
      ) {
        res.status(403).json({
          error: "Missing local application token or JSON content type.",
        });
        return;
      }
    }
    next();
  });
  app.use(async (_req, _res, next) => {
    await recovery;
    next();
  });
  app.use("/api/history", historyRoutes(config, recovery));
  app.use(express.json({ limit: "8kb" }));
  app.get("/api/state", (_req, res) => {
    res.json({
      config,
      result: runner.result,
      running: runner.running,
      batch: batch.status,
      token,
      monitor: monitor.view(60),
      parallel: parallel.status(),
    });
  });
  app.post("/api/inspect", async (_req, res) => {
    if (runner.running || batch.active || setupBusy || monitor.active || parallel.active) {
      res
        .status(409)
        .json({ error: "A measurement or setup check is already running." });
      return;
    }
    setupBusy = true;
    try {
      const [network, tools] = await Promise.all([
        detectNetwork(auxiliary),
        checkTools(auxiliary),
      ]);
      res.json({ network, tools });
    } finally {
      setupBusy = false;
    }
  });
  app.post("/api/servers", async (_req, res) => {
    if (runner.running || batch.active || setupBusy || monitor.active || parallel.active) {
      res
        .status(409)
        .json({ error: "A measurement or setup check is already running." });
      return;
    }
    setupBusy = true;
    try {
      res.json({ output: await listServers(auxiliary) });
    } finally {
      setupBusy = false;
    }
  });
  app.post("/api/server", async (req, res) => {
    if (runner.running || batch.active || setupBusy || monitor.active || parallel.active) {
      res
        .status(409)
        .json({ error: "A measurement or setup check is already running." });
      return;
    }
    setupBusy = true;
    try {
      config = await saveServerId(req.body.serverId);
      res.json({ config });
    } finally {
      setupBusy = false;
    }
  });
  app.post("/api/start", (req, res) => {
    if (setupBusy || batch.active || monitor.active || parallel.active) {
      res.status(409).json({ error: "Wait for the setup check to finish." });
      return;
    }
    try {
      res
        .status(202)
        .json({ result: runner.start(validateInput(req.body), config) });
    } catch (e) {
      res
        .status(runner.running ? 409 : 400)
        .json({ error: e instanceof Error ? e.message : String(e) });
    }
  });
  app.post("/api/batch/start", (_req, res) => {
    if (setupBusy || batch.active || runner.running || monitor.active || parallel.active) {
      res
        .status(409)
        .json({ error: "Wait for the current measurement or setup check." });
      return;
    }
    res.status(202).json({ batch: batch.start(config) });
  });
  app.get("/api/interfaces", async (_req, res) => {
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    res.json({ interfaces: await parallel.list(config, controller.signal) });
  });
  app.post("/api/parallel/start", async (req, res) => {
    if (setupBusy || batch.active || runner.running || monitor.active) {
      res.status(409).json({ error: "Wait for the current measurement or setup check." });
      return;
    }
    res.status(202).json(await parallel.start(req.body?.sessions, config));
  });
  app.post("/api/parallel/stop", async (req, res) => {
    if (req.body?.all === true) await parallel.stopAll();
    else await parallel.session(req.body?.id).stop();
    res.json(parallel.status());
  });
  app.post("/api/parallel/activity", (req, res) => {
    parallel.session(req.body?.id).changeActivity(req.body?.activity);
    res.json({ ok: true });
  });
  app.post("/api/parallel/issue", (req, res) => {
    const session = parallel.session(req.body?.id);
    const issue = session.markIssue();
    res.status(201).json(issue);
  });
  app.post("/api/parallel/issue/edit", (req, res) => {
    parallel.session(req.body?.id).editIssue(req.body?.issue, req.body?.category, req.body?.note);
    res.json({ ok: true });
  });
  app.get("/api/parallel", async (req, res) => {
    const group = req.query.group ?? parallel.groupId;
    let results;
    if (group === parallel.groupId && req.query.saved !== "true") results = parallel.snapshots();
    else {
      const saved = await new MeasurementStore(config).load();
      results = saved.records.flatMap(({result}) =>
        isLatencyMonitor(result) && result.parallel?.groupId === group ? [result] : []);
    }
    const ids = typeof req.query.sessions === "string" ? req.query.sessions.split(",") : null;
    const comparison = buildComparison(
      ids ? results.filter(result => ids.includes(result.metadata.id)) : results,
      req.query.overlap === "true",
      monitorRange(req.query.range),
    );
    res.json({ groupId: group, ...comparison });
  });
  app.post("/api/monitor/start", (req, res) => {
    if (setupBusy || batch.active || runner.running || monitor.active || parallel.active) {
      res
        .status(409)
        .json({ error: "Wait for the current measurement or setup check." });
      return;
    }
    monitor.start(
      validateInput(req.body),
      monitorConfig(req.body?.monitor),
      config,
    );
    res.status(202).json({ monitor: monitor.view(60) });
  });
  app.post("/api/monitor/stop", async (_req, res) => {
    await monitor.stop();
    res.json({ monitor: monitor.view(60) });
  });
  app.post("/api/monitor/activity", (req, res) => {
    monitor.changeActivity(req.body?.activity);
    res.json({ ok: true });
  });
  app.post("/api/monitor/issue", (_req, res) =>
    res.status(201).json(monitor.markIssue()),
  );
  app.post("/api/monitor/issue/edit", (req, res) => {
    monitor.editIssue(req.body?.id, req.body?.category, req.body?.note);
    res.json({ ok: true });
  });
  app.get("/api/monitor", (req, res) => {
    if (req.query.issue) {
      const result = monitor.currentForIssue(String(req.query.id));
      if (!result) throw new Error("Monitoring session not found.");
      res.json(aroundIssue(result, String(req.query.issue)));
    } else res.json({ monitor: monitor.view(monitorRange(req.query.range)) });
  });
  app.post("/api/cancel", (_req, res) => {
    if (parallel.active) return res.status(409).json({ error: "Use the parallel monitoring stop controls." });
    if (monitor.active) void monitor.stop("cancelled");
    else if (batch.active) batch.cancel();
    else runner.cancel();
    res.json({ ok: true });
  });
  app.get("/api/events", (req, res) => {
    res.set({ "Content-Type": "text/event-stream", Connection: "keep-alive" });
    res.flushHeaders();
    const send = (data: unknown) => {
      if (res.writableLength > 2_000_000) {
        res.end();
        return;
      }
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };
    const range = monitorRange(req.query.monitorRange);
    send({
      result: runner.result,
      batch: batch.status,
      monitor: monitor.view(range),
      parallel: parallel.status(),
    });
    const unsubscribeMonitor = monitor.subscribe(() =>
      send({ monitor: monitor.view(range) }),
    );
    const unsubscribeParallel = parallel.subscribe(() => send({ parallel: parallel.status() }));
    const batchListener = (status: BatchStatus) => send({ batch: status });
    batchListeners.add(batchListener);
    const unsubscribe = runner.subscribe(send);
    const heartbeat = setInterval(() => res.write(": keepalive\n\n"), 15000);
    req.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
      unsubscribeMonitor();
      unsubscribeParallel();
      batchListeners.delete(batchListener);
    });
  });
  app.get("/api/export/headers", (_req, res) => {
    res.type("text/plain").send(tsvHeaders());
  });
  app.get("/api/export/json", (_req, res) => {
    if (!runner.result) {
      res.status(404).json({ error: "No measurement yet." });
      return;
    }
    res.json(safeResult(runner.result));
  });
  app.post("/api/export/row", async (req, res) => {
    const result = req.body.id
      ? (await new MeasurementStore(config).load()).records.find(
          (r) => r.result.metadata.id === req.body.id,
        )?.result
      : runner.result;
    if (!result || isLatencyMonitor(result)) {
      res.status(404).json({ error: "No measurement found." });
      return;
    }
    res
      .type("text/plain")
      .send(tsvRow(result, req.body.allowIncomplete === true));
  });
  app.use(
    express.static(fileURLToPath(new URL("../../../public", import.meta.url))),
  );
  app.use(
    (
      error: Error,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      res.status(400).json({ error: error.message });
    },
  );
  return {
    app,
    runner,
    shutdown: () => {
      auxiliary.stopAll();
      return parallel.active
        ? parallel.stopAll("interrupted")
        : monitor.active
        ? monitor.stop("interrupted")
        : batch.active
          ? batch.shutdown()
          : runner.shutdown();
    },
  };
}
