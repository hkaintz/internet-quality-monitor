import { availabilityOf, validAvailability } from "../measurement/monitor-outages.js";
import { interfaceName } from "../measurement/interface-path.js";
import { createHash, randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  unlink,
} from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, join, resolve } from "node:path";
import { configPath } from "../config.js";
import { acquireMeasurementLock } from "../measurement/lock.js";
import { historyColumns, columns } from "../export/tsv.js";
import {
  isLatencyMonitor,
  type Config,
  type MeasurementResult,
  type Result,
} from "../types.js";
import {
  monitorConfig,
  activities,
  issueCategories,
  type LatencyMonitorResult,
  type MonitorSegment,
} from "../measurement/monitor-types.js";

export const schemaVersion = 1;
export const statuses = [
  "successful",
  "incomplete",
  "failed",
  "cancelled",
  "invalid",
  "interrupted",
] as const;
export const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export const tariff = (r: MeasurementResult) =>
  [r.metadata.tariffDownloadMbps, r.metadata.tariffUploadMbps]
    .map((v) => v ?? "")
    .join("/");
const timestamp = (v: unknown) =>
  typeof v === "string" &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(v) &&
  Number.isFinite(Date.parse(v));
const object = (v: unknown) =>
  !!v && typeof v === "object" && !Array.isArray(v);
const strings = (v: unknown) =>
  Array.isArray(v) && v.every((x) => typeof x === "string");
const diagnostic = (text: string) =>
  text
    .replace(/https?:\/\/[^\s]+[?@][^\s]+/g, "[URL omitted]")
    .replace(
      /\b(?:Bearer\s+|(?:password|token|secret|api[_-]?key)\s*[:=]\s*)[^\s,;]+/gi,
      "[credential omitted]",
    );
const numeric = (v: unknown) =>
  v == null || (typeof v === "number" && Number.isFinite(v));

// Strip application secrets, device addresses and Ookla's shareable result URL.
// Raw JSON/JSONL is preserved apart from these fields.
const privateKey =
  /password|credential|token|secret|authorization|cookie|api.?key|bssid|macaddress|internalip|externalip|clientip|publicip|ipaddress|latitude|longitude/i;
export function sanitize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitize);
  if (!object(value)) return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(
        ([key]) =>
          !privateKey.test(key) &&
          ![
            "__proto__",
            "constructor",
            "prototype",
            "expectedSsids",
            "measurementsDirectory",
          ].includes(key),
      )
      .filter(
        ([key, v]) =>
          !(key === "result" && object(v) && "url" in (v as object)),
      )
      .map(([key, v]) => [key, sanitize(v)]),
  );
}

function safeRaw(text: unknown): unknown {
  if (typeof text !== "string") return sanitize(text);
  try {
    const parsed = JSON.parse(text);
    const cleaned = sanitize(parsed);
    return JSON.stringify(parsed) === JSON.stringify(cleaned)
      ? text
      : JSON.stringify(cleaned);
  } catch {
    /* JSONL or diagnostic */
  }
  const lines = text.split("\n");
  if (lines.some((line) => line.trim().startsWith("{"))) {
    return lines
      .map((line) => {
        try {
          const parsed = JSON.parse(line);
          const clean = JSON.stringify(sanitize(parsed));
          return JSON.stringify(parsed) === clean ? line : clean;
        } catch {
          return diagnostic(line);
        }
      })
      .join("\n");
  }
  return diagnostic(text);
}

export function prepareResult(input: Result): Result;
export function prepareResult(
  input: LatencyMonitorResult,
): LatencyMonitorResult;
export function prepareResult(input: unknown): MeasurementResult;
export function prepareResult(input: unknown): MeasurementResult {
  if (!object(input)) throw new Error("Expected a measurement object.");
  const candidate = input as MeasurementResult;
  if (candidate.measurementType === "latency-monitor")
    return prepareMonitor(candidate);
  if (
    candidate.measurementType !== undefined &&
    candidate.measurementType !== "quality-test"
  )
    throw new Error("Unsupported measurement type.");
  const source = candidate;
  if (
    source.schemaVersion !== undefined &&
    source.schemaVersion !== schemaVersion
  )
    throw new Error(
      `Unsupported measurement schema version: ${source.schemaVersion}`,
    );
  const r = sanitize(source) as Result;
  const m = r.metadata;
  if (
    !m ||
    typeof m.id !== "string" ||
    !m.id.trim() ||
    m.id.length > 256 ||
    !timestamp(m.startedAt) ||
    (m.endedAt !== null && !timestamp(m.endedAt)) ||
    !["magenta", "drei", "a1"].includes(m.provider) ||
    ![m.tariffDownloadMbps, m.tariffUploadMbps, m.durationSeconds].every(
      numeric,
    ) ||
    !r.validity ||
    !statuses.includes(r.validity.status as (typeof statuses)[number]) ||
    r.validity.valid !== (r.validity.status === "successful") ||
    !strings(r.validity.reasons) ||
    !strings(r.warnings) ||
    !strings(r.errors) ||
    !Array.isArray(r.phases) ||
    !Array.isArray(r.networkChecks) ||
    !Array.isArray(r.comparisons) ||
    !Array.isArray(r.idlePing) ||
    !Array.isArray(r.loadedPing)
  )
    throw new Error("Invalid measurement metadata, status or result sections.");
  for (const phase of r.phases) {
    if (
      !phase ||
      !["idle", "speedtest", "cooldown", "networkQuality", "prepare"].includes(
        phase.id,
      ) ||
      !["pending", "completed", "failed", "cancelled", "running"].includes(
        phase.status,
      ) ||
      ![phase.startedAt, phase.endedAt].every((v) => v === null || timestamp(v))
    )
      throw new Error("Invalid measurement phase.");
  }
  for (const check of r.networkChecks)
    if (!check || !timestamp(check.at) || !object(check.network))
      throw new Error("Invalid network check.");
  for (const ping of [...r.idlePing, ...r.loadedPing]) {
    if (
      !ping ||
      !["router", "google", "cloudflare"].includes(ping.id) ||
      !object(ping.stats) ||
      !Array.isArray(ping.samples) ||
      !strings(ping.warnings) ||
      (ping.timeOrigin !== undefined && !timestamp(ping.timeOrigin))
    )
      throw new Error("Invalid ping result.");
    if (
      ping.session &&
      (!timestamp(ping.session.startedAt) ||
        !timestamp(ping.session.endedAt) ||
        !object(ping.session.stats) ||
        !Array.isArray(ping.session.samples))
    )
      throw new Error("Invalid ping session.");
    if (
      ping.window &&
      (!timestamp(ping.window.startedAt) ||
        (ping.window.endedAt !== null && !timestamp(ping.window.endedAt)) ||
        typeof ping.window.startSeconds !== "number" ||
        !numeric(ping.window.startSeconds) ||
        !numeric(ping.window.endSeconds) ||
        !object(ping.window.excluded))
    )
      throw new Error("Invalid loaded ping window.");
    for (const sample of [...ping.samples, ...(ping.session?.samples ?? [])])
      if (
        !sample ||
        !Number.isSafeInteger(sample.sequence) ||
        sample.sequence < 0 ||
        !numeric(sample.timeSeconds) ||
        !numeric(sample.latencyMs) ||
        !numeric(sample.receivedAtSeconds) ||
        !numeric(sample.reportedRttMs) ||
        ![sample.sentAt, sample.receivedAt].every(
          (v) => v == null || timestamp(v),
        )
      )
        throw new Error("Invalid ping sample.");
  }
  for (const comparison of r.comparisons)
    if (
      !comparison ||
      !["router", "google", "cloudflare"].includes(comparison.id)
    )
      throw new Error("Invalid ping comparison.");
  if (
    r.provenance &&
    (!["excel", "csv", "tsv"].includes(r.provenance.source) ||
      !timestamp(r.provenance.importedAt) ||
      !timestamp(r.provenance.originalTimestamp) ||
      r.provenance.rawPingSamplesAvailable !== false ||
      r.provenance.rawToolResponsesAvailable !== false)
  )
    throw new Error("Invalid import provenance.");
  if (r.networkQuality && !strings(r.networkQuality.derived))
    throw new Error("Invalid networkQuality result.");
  for (const section of [r.network, r.ookla, r.networkQuality, r.rawTools])
    if (section !== null && !object(section))
      throw new Error("Invalid measurement result section.");
  for (const column of historyColumns) {
    const value = column.value(r);
    if (
      value != null &&
      (column.kind === "number"
        ? typeof value !== "number" || !numeric(value)
        : !["string", "number", "boolean"].includes(typeof value))
    )
      throw new Error(`Invalid value for ${column.header}.`);
  }
  r.schemaVersion ??= schemaVersion;
  return safeResult(r);
}

function prepareMonitor(
  input: LatencyMonitorResult,
  running = false,
): LatencyMonitorResult {
  const r = safeResult(input);
  const m = r.metadata;
  if (
    r.schemaVersion !== 2 ||
    r.pingTimingVersion !== 2 ||
    !m ||
    typeof m.id !== "string" ||
    !m.id ||
    m.id.length > 256 ||
    !timestamp(m.startedAt) ||
    !(running ? m.endedAt === null : timestamp(m.endedAt)) ||
    !["magenta", "drei", "a1"].includes(m.provider) ||
    ![m.tariffDownloadMbps, m.tariffUploadMbps, m.durationSeconds].every(
      numeric,
    ) ||
    !r.validity ||
    !(running
      ? r.validity.status === "running"
      : statuses.includes(r.validity.status as (typeof statuses)[number])) ||
    r.validity.valid !== (r.validity.status === "successful") ||
    !(running
      ? r.termination === null
      : ["duration", "stopped", "cancelled", "failed", "interrupted"].includes(
          r.termination ?? "",
        )) ||
    !strings(r.validity.reasons) ||
    !strings(r.errors) ||
    !strings(r.warnings)
  )
    throw new Error("Invalid latency monitoring metadata or schema.");
  if (
    r.monitoringMethodologyVersion !== undefined &&
    r.monitoringMethodologyVersion !== 2 &&
    r.monitoringMethodologyVersion !== 3
  )
    throw new Error("Unsupported monitoring methodology version.");
  if (
    (r.monitoringMethodologyVersion === 3) !== Boolean(r.parallel) ||
    (r.parallel && (
      !interfaceName(r.parallel.interface) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(r.parallel.groupId) ||
      r.parallel.binding !== "macos-ping-b"
    ))
  ) throw new Error("Invalid parallel monitoring metadata.");
  if (
    (r.parallel || r.availability !== undefined) &&
    (!r.availability || !validAvailability(r.availability))
  ) throw new Error("Invalid monitoring availability data.");
  monitorConfig(r.monitor);
  const moment = (v: { at: string; seconds: number }) =>
    v &&
    timestamp(v.at) &&
    typeof v.seconds === "number" &&
    Number.isFinite(v.seconds) &&
    v.seconds >= 0;
  if (
    !Array.isArray(r.activityChanges) ||
    r.activityChanges.some(
      (v) => !moment(v) || !activities.includes(v.activity),
    ) ||
    !Array.isArray(r.issues) ||
    r.issues.some(
      (v) =>
        !moment(v) ||
        !activities.includes(v.activity) ||
        typeof v.id !== "string" ||
        !v.id ||
        !issueCategories.includes(v.category) ||
        typeof v.note !== "string" ||
        v.note.length > 2000,
    ) ||
    !Array.isArray(r.events) ||
    r.events.some(
      (v) =>
        !moment(v) ||
        typeof v.details !== "string" ||
        ![
          "network-change",
          "disconnected",
          "reconnected",
          "sleep-gap",
          "process-error",
          "process-restart",
          "path-change",
          "binding-uncertain",
          "internet-lost",
          "internet-restored",
        ].includes(v.kind),
    ) ||
    !Array.isArray(r.networkChecks) ||
    r.networkChecks.some((v) => !v || !timestamp(v.at) || !object(v.network)) ||
    (r.network !== null && !object(r.network)) ||
    !Array.isArray(r.networkPeriods) ||
    r.networkPeriods.some(
      (v) =>
        !v ||
        typeof v.startedAtSeconds !== "number" ||
        !numeric(v.startedAtSeconds) ||
        !numeric(v.endedAtSeconds) ||
        !["original", "changed", "unknown"].includes(v.attribution),
    ) ||
    !Array.isArray(r.segments) ||
    !object(r.statistics)
  )
    throw new Error("Invalid latency monitoring annotations or series.");
  if (
    r.gaps &&
    (!Array.isArray(r.gaps) ||
      r.gaps.some(
        (gap) =>
          !gap ||
          !["router", "cloudflare", "google"].includes(gap.target) ||
          !Number.isFinite(gap.startSeconds) ||
          !Number.isFinite(gap.endSeconds) ||
          gap.startSeconds < 0 ||
          gap.endSeconds < gap.startSeconds ||
          !strings(gap.reasons),
      ))
  )
    throw new Error("Invalid monitoring gaps.");
  for (const segment of r.segments) {
    if (
      !segment ||
      !["router", "cloudflare", "google"].includes(segment.id) ||
      !timestamp(segment.startedAt) ||
      !timestamp(segment.endedAt) ||
      !timestamp(segment.timeOrigin) ||
      typeof segment.startedSeconds !== "number" ||
      !numeric(segment.startedSeconds) ||
      typeof segment.endedSeconds !== "number" ||
      !numeric(segment.endedSeconds) ||
      !Array.isArray(segment.samples) ||
      (segment.raw !== null && typeof segment.raw !== "string") ||
      !strings(segment.warnings) ||
      !object(segment.stats)
    )
      throw new Error("Invalid continuous ping segment.");
    for (const sample of segment.samples)
      if (
        !sample ||
        !Number.isSafeInteger(sample.sequence) ||
        sample.sequence < 0 ||
        ![
          sample.timeSeconds,
          sample.receivedAtSeconds,
          sample.latencyMs,
          sample.reportedRttMs,
        ].every(numeric) ||
        ![sample.sentAt, sample.receivedAt].every(
          (value) => value == null || timestamp(value),
        )
      )
        throw new Error("Invalid continuous ping sample.");
  }
  return r;
}

export function safeResult<T extends MeasurementResult>(source: T): T {
  const r = sanitize(source) as T;
  r.warnings = r.warnings.map(diagnostic);
  r.errors = r.errors.map(diagnostic);
  r.validity.reasons = r.validity.reasons.map(diagnostic);
  if (!isLatencyMonitor(r) && r.rawTools) {
    for (const [key, raw] of Object.entries(r.rawTools)) {
      if (
        object(raw) &&
        ("stdout" in (raw as object) || "stderr" in (raw as object))
      ) {
        const output = raw as Record<string, unknown>;
        r.rawTools[key] = {
          ...output,
          stdout: safeRaw(output.stdout),
          stderr: safeRaw(output.stderr),
        };
      } else r.rawTools[key] = safeRaw(raw);
    }
  }
  return r;
}

const canonical = (v: unknown): string => {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (object(v))
    return (
      "{" +
      Object.entries(v as object)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, x]) => JSON.stringify(k) + ":" + canonical(x))
        .join(",") +
      "}"
    );
  return JSON.stringify(v) ?? "null";
};
const identityHeaders = new Set([
  "Date",
  "Time",
  "Provider",
  "Tariff download Mbps",
  "Tariff upload Mbps",
  "Wi-Fi SSID",
  "Network interface",
  "Gateway",
  "Ookla server ID",
]);
export const legacyIdentity = (r: Result) =>
  hash(
    JSON.stringify(
      columns
        .filter((c) => identityHeaders.has(c.header))
        .map((c) => c.value(r) ?? null),
    ),
  );
function withoutImportTime(r: MeasurementResult) {
  return r.provenance
    ? {
        ...r,
        provenance: {
          ...r.provenance,
          importedAt: "",
          filename: null,
          source: "tsv",
        },
      }
    : r;
}
export function classify(r: MeasurementResult, existing: MeasurementResult[]) {
  const match =
    existing.find((other) => other.metadata.id === r.metadata.id) ??
    existing.find(
      (other) =>
        !isLatencyMonitor(r) &&
        !isLatencyMonitor(other) &&
        (r.provenance || other.provenance) &&
        legacyIdentity(other) === legacyIdentity(r),
    );
  if (!match) return "new";
  if (canonical(withoutImportTime(match)) === canonical(withoutImportTime(r)))
    return "duplicate";
  return "conflict";
}

export class MeasurementStore {
  readonly directory: string;
  constructor(config: Config) {
    this.directory = resolve(
      dirname(configPath),
      config.measurementsDirectory ?? "measurements",
    );
  }

  async load() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const entries = await readdir(this.directory, { withFileTypes: true });
    const records: { file: string; result: MeasurementResult }[] = [];
    const warnings: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      try {
        const result = prepareResult(
          JSON.parse(await readFile(join(this.directory, entry.name), "utf8")),
        );
        if (
          records.some(
            (record) => record.result.metadata.id === result.metadata.id,
          )
        )
          throw new Error("Duplicate measurement identifier in storage.");
        records.push({ file: entry.name, result });
      } catch (e) {
        warnings.push(
          `${entry.name}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    records.sort(
      (a, b) =>
        Date.parse(b.result.metadata.startedAt) -
        Date.parse(a.result.metadata.startedAt),
    );
    return { records, warnings };
  }

  private async acquireWriteLock() {
    for (let attempt = 0; ; attempt++) {
      try {
        return await acquireMeasurementLock(
          join(this.directory, ".write.lock"),
        );
      } catch (error) {
        if (
          attempt >= 100 ||
          !(error instanceof Error) ||
          !error.message.includes("already running")
        )
          throw error;
        await delay(50);
      }
    }
  }

  async save(results: MeasurementResult[]) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const release = await this.acquireWriteLock();
    try {
      const { records } = await this.load();
      const existing = records.map((record) => record.result);
      const outcomes = [];
      for (const candidate of results) {
        const result = prepareResult(candidate);
        const status = classify(result, existing);
        if (status === "new") {
          await this.write(result);
          existing.push(result);
        }
        outcomes.push({ id: result.metadata.id, status });
      }
      return outcomes;
    } finally {
      await release();
    }
  }

  private async write(result: MeasurementResult) {
    const { id, startedAt, provider } = result.metadata;
    const filename = `${new Date(startedAt).toISOString().replaceAll(":", "-")}_${result.measurementType ?? "quality-test"}_${provider}_${tariff(result).replace("/", "-")}_${hash(id)}.json`;
    await this.atomicWrite(result, join(this.directory, filename), false);
  }

  private async atomicWrite(
    result: unknown,
    destination: string,
    replace: boolean,
  ) {
    const temp = join(this.directory, `.measurement-${randomUUID()}.tmp`);
    const file = await open(temp, "wx", 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify(result, null, 2) + "\n");
        await file.sync();
      } finally {
        await file.close();
      }
      // A hard link publishes the complete file atomically and refuses overwrite.
      if (replace) await rename(temp, destination);
      else await link(temp, destination);
    } finally {
      await unlink(temp).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }

  private checkpointPath(id: string) {
    return join(this.directory, `.monitor-${hash(id)}.checkpoint`);
  }

  // Finished ping segments are immutable. Publish each once and keep only
  // the current segments and session metadata in each atomic checkpoint.
  private checkpointSegments = new Map<string, number>();
  private segmentPath(id: string, index: number) {
    return join(this.directory, `.monitor-${hash(id)}.${index}.segment`);
  }

  private continuousCheckpoints = new Map<
    string,
    Map<
      string,
      {
        parts: string[];
        samples: MonitorSegment["samples"];
        raw: number;
        stderr: number;
      }
    >
  >();

  private async checkpointContinuous(result: LatencyMonitorResult) {
    const id = result.metadata.id;
    const previous = this.continuousCheckpoints.get(id);
    const next = new Map(previous);
    const segments = [];
    for (const segment of result.segments) {
      const key = segment.segmentId;
      if (!key) throw new Error("Missing monitoring segment identifier.");
      const prior = next.get(key);
      // Include a short overlap for pending replies and exclusion updates.
      const offset = Math.max(0, (prior?.samples.length ?? 0) - 32);
      const { samples, raw, stderr, ...header } = segment;
      const updates = [];
      for (let index = 0; index < offset; index++) {
        const sample = samples[index];
        const old = prior?.samples[index];
        // The parser caches unchanged samples. Only compare values when an
        // older reply or an exclusion has actually changed a cached object.
        if (sample !== old && JSON.stringify(sample) !== JSON.stringify(old))
          updates.push({ index, sample });
      }
      const tail = samples.slice(offset);
      const changed =
        !prior ||
        samples.length !== prior.samples.length ||
        updates.length > 0 ||
        tail.some((sample, index) => {
          const old = prior.samples[offset + index];
          return (
            sample !== old && JSON.stringify(sample) !== JSON.stringify(old)
          );
        }) ||
        (raw?.length ?? 0) !== prior.raw ||
        (stderr?.length ?? 0) !== prior.stderr;
      const parts = [...(prior?.parts ?? [])];
      if (changed) {
        const name = `.monitor-${hash(id)}.${randomUUID()}.part`;
        await this.atomicWrite(
          {
            offset,
            updates,
            samples: tail,
            raw: raw?.slice(prior?.raw ?? 0) ?? "",
            stderr: stderr?.slice(prior?.stderr ?? 0) ?? "",
          },
          join(this.directory, name),
          false,
        );
        parts.push(name);
      }
      next.set(key, {
        parts,
        samples,
        raw: raw?.length ?? 0,
        stderr: stderr?.length ?? 0,
      });
      segments.push({ ...header, parts, samples: [], raw: null });
    }
    const partial = prepareMonitor({ ...result, segments }, true);
    await this.atomicWrite(partial, this.checkpointPath(id), true);
    this.continuousCheckpoints.set(id, next);
  }

  private async recoverSegment(
    id: string,
    segment: MonitorSegment & { parts?: string[] },
  ) {
    const { parts, ...data } = segment;
    if (!parts) return segment;
    const samples: MonitorSegment["samples"] = [];
    let raw = "",
      stderr = "";
    const prefix = `.monitor-${hash(id)}.`;
    for (const part of parts) {
      if (
        typeof part !== "string" ||
        !part.startsWith(prefix) ||
        !/^[a-f0-9-]{36}\.part$/.test(part.slice(prefix.length))
      )
        throw new Error("Invalid monitoring checkpoint part.");
      const entry = JSON.parse(
        await readFile(join(this.directory, part), "utf8"),
      );
      if (
        !Number.isSafeInteger(entry.offset) ||
        entry.offset < 0 ||
        entry.offset > samples.length ||
        !Array.isArray(entry.samples) ||
        typeof entry.raw !== "string" ||
        typeof entry.stderr !== "string"
      )
        throw new Error("Invalid monitoring checkpoint contents.");
      for (const update of entry.updates ?? []) {
        if (
          !Number.isSafeInteger(update.index) ||
          update.index < 0 ||
          update.index >= entry.offset
        )
          throw new Error("Invalid monitoring checkpoint update.");
        samples[update.index] = update.sample;
      }
      samples.length = entry.offset;
      for (const sample of entry.samples) samples.push(sample);
      raw += entry.raw;
      stderr += entry.stderr;
    }
    return { ...data, samples, raw, ...(stderr && { stderr }) };
  }

  async checkpoint(result: LatencyMonitorResult, finalized = 0) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (result.monitoringMethodologyVersion === 2 || result.monitoringMethodologyVersion === 3)
      return this.checkpointContinuous(result);
    const id = result.metadata.id;
    for (
      let index = this.checkpointSegments.get(id) ?? 0;
      index < finalized;
      index++
    ) {
      await this.atomicWrite(
        sanitize(result.segments[index]),
        this.segmentPath(id, index),
        true,
      );
      this.checkpointSegments.set(id, index + 1);
    }
    const partial = prepareMonitor(
      { ...result, segments: result.segments.slice(finalized) },
      true,
    );
    await this.atomicWrite(
      { ...partial, committedSegments: finalized },
      this.checkpointPath(id),
      true,
    );
  }

  async clearCheckpoint(
    id: string,
    count = this.checkpointSegments.get(id) ?? 0,
  ) {
    const remove = (file: string) =>
      unlink(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    await remove(this.checkpointPath(id));
    for (let index = 0; index < count; index++)
      await remove(this.segmentPath(id, index));
    this.checkpointSegments.delete(id);
    const prefix = `.monitor-${hash(id)}.`;
    for (const name of await readdir(this.directory)) {
      if (
        name.startsWith(prefix) &&
        /^[a-f0-9-]{36}\.part$/.test(name.slice(prefix.length))
      )
        await remove(join(this.directory, name));
    }
    this.continuousCheckpoints.delete(id);
  }

  async recoverMonitors() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    let release: (() => Promise<void>) | undefined;
    const warnings: string[] = [];
    const entries = (
      await readdir(this.directory, { withFileTypes: true })
    ).filter(
      (entry) =>
        entry.isFile() &&
        /^\.monitor-[a-f0-9]{64}\.checkpoint$/.test(entry.name),
    );
    if (!entries.length) return warnings;
    try {
      release = await acquireMeasurementLock();
    } catch (error) {
      if (error instanceof Error && error.message.includes("already running"))
        return warnings;
      throw error;
    }
    try {
      for (const entry of entries) {
        try {
          const { committedSegments = 0, ...partial } = JSON.parse(
            await readFile(join(this.directory, entry.name), "utf8"),
          );
          if (
            !Number.isSafeInteger(committedSegments) ||
            committedSegments < 0 ||
            committedSegments > 100000 ||
            entry.name !==
              `.monitor-${hash(partial.metadata?.id ?? "")}.checkpoint`
          )
            throw new Error("Invalid checkpoint manifest.");
          const completed = [];
          for (let index = 0; index < committedSegments; index++)
            completed.push(
              JSON.parse(
                await readFile(
                  this.segmentPath(partial.metadata.id, index),
                  "utf8",
                ),
              ),
            );
          const segments = [];
          for (const segment of partial.segments)
            segments.push(
              await this.recoverSegment(partial.metadata.id, segment),
            );
          const r = prepareMonitor(
            { ...partial, segments: [...completed, ...segments] },
            true,
          );
          const elapsed = r.metadata.durationSeconds ?? 0;
          r.metadata.endedAt = new Date(
            Date.parse(r.metadata.startedAt) + elapsed * 1000,
          ).toISOString();
          r.termination = "interrupted";
          if (r.parallel)
            r.availability = availabilityOf(r.segments, r.monitor.intervalSeconds, elapsed, false);
          r.validity = {
            valid: false,
            status: "interrupted",
            reasons: ["Application terminated before final save."],
          };
          r.warnings.push("Recovered from the last checkpoint.");
          const period = r.networkPeriods.at(-1);
          if (period) period.endedAtSeconds = elapsed;
          await this.save([r]);
          await this.clearCheckpoint(r.metadata.id, committedSegments);
        } catch {
          warnings.push("A monitoring checkpoint could not be recovered.");
        }
      }
      return warnings;
    } finally {
      await release();
    }
  }

  async editMonitor(id: string, edit: (result: LatencyMonitorResult) => void) {
    const release = await this.acquireWriteLock();
    try {
      const entry = (await this.load()).records.find(
        (item) => item.result.metadata.id === id,
      );
      if (!entry || !isLatencyMonitor(entry.result))
        throw new Error("Monitoring session not found.");
      edit(entry.result);
      await this.atomicWrite(
        prepareMonitor(entry.result),
        join(this.directory, entry.file),
        true,
      );
    } finally {
      await release();
    }
  }

  async delete(id: string) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const release = await this.acquireWriteLock();
    try {
      const { records } = await this.load();
      const entry = records.find((record) => record.result.metadata.id === id);
      if (!entry) throw new Error("Measurement not found.");
      await unlink(join(this.directory, entry.file));
    } finally {
      await release();
    }
  }
}

const viennaDate = new Intl.DateTimeFormat("en-AT", {
  timeZone: "Europe/Vienna",
  year: "numeric",
  month: "numeric",
  day: "numeric",
});
const viennaTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Vienna",
  hourCycle: "h23",
  hour: "2-digit",
  minute: "2-digit",
});

export function filterResults(
  results: MeasurementResult[],
  filters: Record<string, unknown>,
  now = new Date(),
) {
  const today = filters.date === "today" ? viennaDate.format(now) : undefined;
  const { fromTime } = filters;
  const from = typeof fromTime === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(fromTime)
    ? fromTime
    : undefined;
  return results.filter(
    (r) =>
      (!filters.group || (isLatencyMonitor(r) && r.parallel?.groupId === filters.group)) &&
      (!filters.provider || r.metadata.provider === filters.provider) &&
      (!filters.tariff || tariff(r) === filters.tariff) &&
      (!filters.status || r.validity.status === filters.status) &&
      (!filters.type || (r.measurementType ?? "quality-test") === filters.type) &&
      (!today || viennaDate.format(new Date(r.metadata.startedAt)) === today) &&
      (!from || viennaTime.format(new Date(r.metadata.startedAt)) >= from),
  );
}

export function exportJson(measurements: MeasurementResult[]) {
  return {
    schemaVersion,
    exportedAt: new Date().toISOString(),
    count: measurements.length,
    measurements,
  };
}
