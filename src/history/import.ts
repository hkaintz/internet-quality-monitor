import readXlsxFile from "read-excel-file/node";
import { parse } from "csv-parse/sync";
import { basename } from "node:path";
import { historyColumns } from "../export/tsv.js";
import {
  isLatencyMonitor,
  type MeasurementResult,
  type Result,
} from "../types.js";
import {
  classify,
  legacyIdentity,
  prepareResult,
  schemaVersion,
} from "./store.js";

type Source = NonNullable<Result["provenance"]>["source"];
type Candidate = { result?: MeasurementResult; warning?: string };
export type ImportRequest = {
  filename?: string;
  text?: string;
  base64?: string;
  sheet?: string;
};
const vienna = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Vienna",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function excelDate(value: unknown): Date | null {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    return null;
  return new Date(Date.UTC(1899, 11, 30) + Math.round(value * 86400000));
}

export function legacyTimestamp(date: unknown, time: unknown) {
  const d =
    excelDate(date)?.toISOString().slice(0, 10) ??
    String(date ?? "")
      .trim()
      .replace(/^(\d\d)\.(\d\d)\.(\d{4})$/, "$3-$2-$1");
  const t =
    excelDate(time)?.toISOString().slice(11, 19) ?? String(time ?? "").trim();
  const wall = `${d} ${t}`;
  if (!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(wall))
    throw new Error("Missing or invalid date/time.");
  const utc = Date.parse(`${d}T${t}Z`);
  const candidates = [2, 1, 0]
    .map((offset) => new Date(utc - offset * 3600000))
    .filter(
      (candidate) =>
        Number.isFinite(candidate.getTime()) &&
        vienna.format(candidate) === wall,
    );
  if (!candidates.length)
    throw new Error(
      "Invalid date or non-existent local time in Europe/Vienna.",
    );
  return {
    iso: candidates[0]!.toISOString(),
    warning:
      candidates.length > 1
        ? "Ambiguous Vienna clock-change time. Used the earlier occurrence."
        : undefined,
  };
}

function numericCell(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const s = String(value).trim();
  if (!/^[+-]?(?:\d+(?:[.,]\d+)?|[.,]\d+)(?:e[+-]?\d+)?$/i.test(s))
    throw new Error(`Invalid number: ${s.slice(0, 80)}`);
  const n = Number(s.replace(",", "."));
  if (!Number.isFinite(n)) throw new Error("Number is out of range.");
  return n;
}

const normalizeHeader = (v: unknown) =>
  String(v ?? "")
    .replace(/^\uFEFF/, "")
    .trim()
    .toLowerCase();
const targetFields = ["idlePing", "loadedPing", "comparisons"];
const network = {
  interface: null,
  connectionType: null,
  ssid: null,
  rssiDbm: null,
  gateway: null,
  warnings: [],
};
const ookla = {
  durationSeconds: null,
  downloadedBytes: null,
  uploadedBytes: null,
  serverHost: null,
  serverLocation: null,
  raw: null,
};
const apple = {
  transportLatencyMs: null,
  securityLatencyMs: null,
  httpLatencyMs: null,
  downloadedBytes: null,
  uploadedBytes: null,
  downloadFlows: null,
  uploadFlows: null,
  protocols: null,
  derived: [],
  raw: null,
};

export function importRows(
  rows: unknown[][],
  source: Source,
  filename: string | null,
) {
  const headerIndex = rows.findIndex(
    (row) =>
      row.some((cell) => normalizeHeader(cell) === "provider") &&
      row.some((cell) =>
        ["date", "started at iso"].includes(normalizeHeader(cell)),
      ),
  );
  if (headerIndex < 0)
    throw new Error(
      "Include a header row with Provider and Date (or Started at ISO).",
    );
  const headers = rows[headerIndex]!.map(normalizeHeader);
  const known = new Map(
    historyColumns.map((c) => [normalizeHeader(c.header), c]),
  );
  const recognized = headers.filter((header) => known.has(header));
  if (new Set(recognized).size !== recognized.length)
    throw new Error("The header row contains duplicate recognized columns.");
  const unknownColumns = [
    ...new Set(headers.filter((header) => header && !known.has(header))),
  ];
  const candidates: Candidate[] = [];
  for (const [index, row] of rows.entries()) {
    if (index <= headerIndex || !row.some((v) => v != null && v !== ""))
      continue;
    try {
      const cell = (name: string) => row[headers.indexOf(name)];
      const original = cell("started at iso");
      const date = original
        ? { iso: String(original), warning: undefined }
        : legacyTimestamp(cell("date"), cell("time"));
      const rawWarnings = String(cell("measurement warnings") ?? "").replace(
        /^'(?=[=+\-@])/,
        "",
      );
      const r: Result = {
        metadata: {
          id: "",
          startedAt: date.iso,
          endedAt: null,
          durationSeconds: null,
          provider: "magenta",
          tariffDownloadMbps: null,
          tariffUploadMbps: null,
          macOSVersion: null,
          tools: {},
          methodology: null,
        },
        network: null,
        networkChecks: [],
        idlePing: [],
        loadedPing: [],
        comparisons: [],
        ookla: null,
        networkQuality: null,
        phases: [],
        rawTools: null,
        errors: [],
        warnings: rawWarnings ? [rawWarnings] : [],
        validity: {
          valid: false,
          status: "successful",
          reasons: String(cell("validity reasons") ?? "")
            .split(" | ")
            .filter(Boolean),
        },
        provenance: {
          source,
          filename,
          importedAt: new Date().toISOString(),
          originalTimestamp: date.iso,
          rawPingSamplesAvailable: false,
          rawToolResponsesAvailable: false,
        },
      };
      if (date.warning) r.warnings.push(date.warning);
      // The paths originate only from the shared column definitions, never user headers.
      const fields: Record<string, Record<string, unknown>> = {};
      headers.forEach((header, i) => {
        const col = known.get(header);
        if (
          !col?.path ||
          col.path === "warnings" ||
          col.path.startsWith("provenance.")
        )
          return;
        const value = row[i];
        if (value == null || value === "") return;
        const text = String(value).replace(/^'(?=\s*[=+\-@])/, "");
        const number =
          col.kind === "number" ||
          (col.kind === "mixed" && /^[+-]?\d+(?:[.,]\d+)?$/.test(text));
        let parsed = number ? numericCell(value) : text;
        if (["metadata.provider", "validity.status"].includes(col.path))
          parsed = text.trim().toLowerCase();
        if (
          col.path === "metadata.provider" &&
          !["magenta", "drei", "a1"].includes(String(parsed))
        )
          throw new Error("Unknown provider.");
        const parts = col.path.split(".");
        const key = parts.pop()!;
        (fields[parts.join(".")] ??= {})[key] = parsed;
      });
      if (!fields.metadata?.provider) throw new Error("Missing provider.");
      Object.assign(r.metadata, fields.metadata);
      Object.assign(r.validity, fields.validity);
      r.validity.valid = r.validity.status === "successful";
      if (
        cell("measurement valid") != null &&
        cell("measurement valid") !== "" &&
        String(cell("measurement valid")).toLowerCase() !==
          String(r.validity.valid)
      )
        throw new Error("Status and validity disagree.");
      if (fields.network) r.network = { ...network, ...fields.network };
      for (const section of ["ookla", "networkQuality"] as const) {
        if (!fields[section]) continue;
        const defaults = Object.fromEntries(
          historyColumns
            .filter((c) => c.path?.startsWith(section + "."))
            .map((c) => [c.path!.split(".")[1], null]),
        );
        Object.assign(r, {
          [section]: {
            ...defaults,
            ...(section === "ookla" ? ookla : apple),
            ...fields[section],
          },
        });
      }
      for (const section of targetFields) {
        const entries = Object.entries(fields)
          .filter(([key]) => key.startsWith(section + "."))
          .map(([key, values]) => {
            const id = key.split(".")[1];
            const defaults = Object.fromEntries(
              historyColumns
                .filter((c) => c.path?.startsWith(key + "."))
                .map((c) => [c.path!.split(".")[2], null]),
            );
            return section === "comparisons"
              ? { id, ...defaults, ...values }
              : {
                  id,
                  host: id === "router" ? (r.network?.gateway ?? null) : null,
                  stats: { ...defaults, ...values },
                  samples: [],
                  raw: null,
                  warnings: [],
                };
          });
        Object.assign(r, { [section]: entries });
      }
      r.metadata.id ||= "legacy-" + legacyIdentity(r);
      candidates.push({ result: prepareResult(r), warning: date.warning });
    } catch (e) {
      candidates.push({
        warning: `Row ${index + 1}: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  }
  return { candidates, unknownColumns };
}

export async function decodeImport(input: ImportRequest) {
  const filename =
    typeof input.filename === "string"
      ? basename(input.filename.replaceAll("\\", "/")).slice(0, 255)
      : null;
  const suffix = filename?.split(".").pop()?.toLowerCase();
  const content =
    typeof input.text === "string" ? input.text.replace(/^\uFEFF/, "") : "";
  if (suffix === "xlsx") {
    if (typeof input.base64 !== "string")
      throw new Error("Missing Excel file.");
    const sheets = await readXlsxFile(Buffer.from(input.base64, "base64"));
    const names = sheets.map((s) => s.sheet);
    if (!input.sheet && names.length > 1)
      return { sheets: names, candidates: [], unknownColumns: [] };
    const sheet = input.sheet
      ? sheets.find((s) => s.sheet === input.sheet)
      : sheets[0];
    if (!sheet) throw new Error("Select an available worksheet.");
    return { ...importRows(sheet.data, "excel", filename), sheets: names };
  }
  if (suffix === "json" || (!filename && /^\s*\{/.test(content))) {
    const data = JSON.parse(content);
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw new Error("Expected a JSON measurement or collection.");
    const collection = Object.hasOwn(data, "measurements");
    if (
      collection &&
      (data.schemaVersion !== schemaVersion ||
        !Array.isArray(data.measurements) ||
        data.count !== data.measurements.length)
    )
      throw new Error(
        "Unsupported JSON collection schema version or inconsistent measurement count.",
      );
    const candidates: Candidate[] = (
      collection ? data.measurements : [data]
    ).map((record: unknown, index: number) => {
      try {
        return { result: prepareResult(record) };
      } catch (e) {
        return {
          warning: `Measurement ${index + 1}: ${e instanceof Error ? e.message : String(e)}`,
        };
      }
    });
    return { candidates, unknownColumns: [], sheets: [] };
  }
  if (filename && suffix !== "csv" && suffix !== "tsv")
    throw new Error("Choose an XLSX, CSV, TSV or JSON file.");
  const delimiter = suffix === "csv" ? ";" : "\t";
  const rows = parse(content, {
    delimiter,
    bom: true,
    relax_column_count: true,
    skip_empty_lines: true,
  });
  return {
    ...importRows(rows, suffix === "csv" ? "csv" : "tsv", filename),
    sheets: [],
  };
}

export function previewImport(
  candidates: Candidate[],
  existing: MeasurementResult[],
) {
  const known = [...existing];
  return candidates.map(({ result, warning }) => {
    if (!result)
      return {
        status: "invalid" as const,
        warning,
        metadata: null,
        ookla: null,
      };
    const status = classify(result, known);
    if (status === "new") known.push(result);
    return {
      status,
      warning:
        status === "conflict"
          ? "Same measurement identity with different data."
          : warning,
      metadata: result.metadata,
      ookla:
        !isLatencyMonitor(result) && result.ookla
          ? {
              downloadMbps: result.ookla.downloadMbps,
              uploadMbps: result.ookla.uploadMbps,
            }
          : null,
    };
  });
}
