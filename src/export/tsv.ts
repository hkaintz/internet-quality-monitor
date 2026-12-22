import type {
  Result,
  PingStats,
  TargetId,
  NetworkQualityResult,
} from "../types.js";
type Cell = string | number | null | undefined;
interface Column {
  header: string;
  path?: string;
  kind?: "number" | "text" | "mixed";
  value: (r: Result) => Cell;
}
const dateParts = (r: Result) =>
  Object.fromEntries(
    new Intl.DateTimeFormat("de-AT", {
      timeZone: "Europe/Vienna",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(new Date(r.metadata.startedAt))
      .map((p) => [p.type, p.value]),
  );
export const columns: Column[] = [
  {
    header: "Date",
    value: (r) => {
      const p = dateParts(r);
      return `${p.day}.${p.month}.${p.year}`;
    },
  },
  {
    header: "Time",
    value: (r) => {
      const p = dateParts(r);
      return `${p.hour}:${p.minute}:${p.second}`;
    },
  },
  {
    header: "Provider",
    path: "metadata.provider",
    kind: "text",
    value: (r) => r.metadata.provider,
  },
  {
    header: "Tariff download Mbps",
    path: "metadata.tariffDownloadMbps",
    kind: "number",
    value: (r) => r.metadata.tariffDownloadMbps,
  },
  {
    header: "Tariff upload Mbps",
    path: "metadata.tariffUploadMbps",
    kind: "number",
    value: (r) => r.metadata.tariffUploadMbps,
  },
  {
    header: "Measurement duration seconds",
    path: "metadata.durationSeconds",
    kind: "number",
    value: (r) => r.metadata.durationSeconds,
  },
  {
    header: "Network interface",
    path: "network.interface",
    kind: "text",
    value: (r) => r.network?.interface,
  },
  {
    header: "Connection type",
    path: "network.connectionType",
    kind: "text",
    value: (r) => r.network?.connectionType,
  },
  {
    header: "Wi-Fi SSID",
    path: "network.ssid",
    kind: "text",
    value: (r) => r.network?.ssid,
  },
  {
    header: "Wi-Fi RSSI dBm",
    path: "network.rssiDbm",
    kind: "number",
    value: (r) => r.network?.rssiDbm,
  },
  {
    header: "Gateway",
    path: "network.gateway",
    kind: "text",
    value: (r) => r.network?.gateway,
  },
  {
    header: "Ookla server ID",
    path: "ookla.serverId",
    kind: "number",
    value: (r) =>
      r.ookla?.serverId ?? r.metadata.methodology?.speedtest.serverId,
  },
  {
    header: "Ookla server name",
    path: "ookla.serverName",
    kind: "text",
    value: (r) => r.ookla?.serverName,
  },
  {
    header: "networkQuality endpoint",
    path: "networkQuality.endpoint",
    kind: "text",
    value: (r) => r.networkQuality?.endpoint,
  },
  {
    header: "Measurement status",
    path: "validity.status",
    kind: "text",
    value: (r) => r.validity.status,
  },
  {
    header: "Measurement warnings",
    path: "warnings",
    kind: "text",
    value: (r) => [...r.warnings, ...r.errors].join(" | "),
  },
];
for (const [key, label] of Object.entries({
  downloadMbps: "Download Mbps",
  uploadMbps: "Upload Mbps",
  idleLatencyMs: "Idle latency ms",
  idleJitterMs: "Idle jitter ms",
  downloadLatencyMs: "Download latency ms",
  downloadJitterMs: "Download jitter ms",
  uploadLatencyMs: "Upload latency ms",
  uploadJitterMs: "Upload jitter ms",
  packetLossPercent: "Packet loss %",
}))
  columns.push({
    header: `Ookla ${label}`,
    path: `ookla.${key}`,
    kind: "number",
    value: (r) => r.ookla?.[key as keyof NonNullable<Result["ookla"]>] as Cell,
  });
export const pingMetrics: [keyof PingStats, string][] = [
  ["sent", "Packets sent"],
  ["received", "Packets received"],
  ["lost", "Packets lost"],
  ["minMs", "Minimum ms"],
  ["averageMs", "Average ms"],
  ["medianMs", "Median ms"],
  ["p95Ms", "P95 ms"],
  ["p99Ms", "P99 ms"],
  ["maxMs", "Maximum ms"],
  ["stddevMs", "Standard deviation ms"],
  ["lossPercent", "Packet loss %"],
  ["spikes50", "Spikes above 50 ms"],
  ["spikes100", "Spikes above 100 ms"],
  ["spikes200", "Spikes above 200 ms"],
  ["maxConsecutiveLoss", "Maximum consecutive lost packets"],
];
const targets: TargetId[] = ["router", "cloudflare", "google"];
for (const mode of ["idlePing", "loadedPing"] as const)
  for (const target of targets)
    for (const [key, label] of pingMetrics)
      columns.push({
        path: `${mode}.${target}.${key}`,
        kind: "number",
        header: `${mode === "idlePing" ? "Idle" : "Loaded"} ${target} ${label}`,
        value: (r) => r[mode].find((p) => p.id === target)?.stats[key],
      });
for (const target of targets)
  for (const [key, label] of Object.entries({
    medianIncreaseMs: "Median latency increase ms",
    averageIncreaseMs: "Average latency increase ms",
    p95IncreaseMs: "P95 latency increase ms",
    lossIncreasePoints: "Packet loss increase percentage points",
  }))
    columns.push({
      header: `Comparison ${target} ${label}`,
      path: `comparisons.${target}.${key}`,
      kind: "number",
      value: (r) =>
        r.comparisons.find((p) => p.id === target)?.[key as "medianIncreaseMs"],
    });
const nqMetrics: [keyof NetworkQualityResult, string][] = [
  ["downloadMbps", "Download Mbps"],
  ["uploadMbps", "Upload Mbps"],
  ["idleLatencyMs", "Idle latency ms"],
  ["idleResponsivenessRpm", "Idle responsiveness RPM"],
  ["loadedLatencyMs", "Loaded latency ms"],
  ["responsivenessRpm", "Responsiveness RPM"],
  ["classification", "Responsiveness classification"],
  ["httpLoadedLatencyMs", "HTTP loaded latency ms"],
  ["downloadAccuracy", "Download measurement accuracy"],
  ["uploadAccuracy", "Upload measurement accuracy"],
  ["idleAccuracy", "Idle latency measurement accuracy"],
  ["responsivenessAccuracy", "Responsiveness measurement accuracy"],
  ["durationSeconds", "Test duration seconds"],
];
for (const [key, label] of nqMetrics)
  columns.push({
    header: `Apple networkQuality ${label}`,
    path: `networkQuality.${key}`,
    kind: key.endsWith("Accuracy")
      ? "mixed"
      : key === "classification"
        ? "text"
        : "number",
    value: (r) => r.networkQuality?.[key] as Cell,
  });
export function formatCell(value: Cell): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number")
    return Number.isFinite(value)
      ? String(Number(value.toFixed(3))).replace(".", ",")
      : "";
  const clean = value.replace(/[\t\r\n\u0000-\u001f\u007f]/g, " ");
  return /^[\s]*[=+\-@]/.test(clean) ? `'${clean}` : clean;
}
export function tsvHeaders(): string {
  return columns.map((c) => c.header).join("\t");
}
export function tsvRow(result: Result, allowIncomplete = false): string {
  if (
    !(result.validity.valid && result.validity.status === "successful") &&
    !(allowIncomplete && result.validity.status === "incomplete")
  )
    throw new Error(
      "Excel row export requires a valid successful result. Incomplete results require an explicit warning acknowledgement.",
    );
  return columns.map((c) => formatCell(c.value(result))).join("\t");
}

// History adds fields without changing the existing clipboard column contract.
export const historyColumns: Column[] = [...columns];
const extra = (
  header: string,
  path: string,
  kind: NonNullable<Column["kind"]> = "text",
) => {
  historyColumns.push({
    header,
    path,
    kind,
    value: (r) => {
      let current: unknown = r;
      for (const key of path.split(".")) {
        current =
          current && typeof current === "object"
            ? (current as Record<string, unknown>)[key]
            : null;
      }
      return current as Cell;
    },
  });
};
extra("Measurement ID", "metadata.id");
extra("Started at ISO", "metadata.startedAt");
extra("Ended at ISO", "metadata.endedAt");
extra("macOS version", "metadata.macOSVersion");
extra("Import source", "provenance.source");
extra("Ookla server location", "ookla.serverLocation");
extra("Ookla server host", "ookla.serverHost");
for (const [prefix, section, metrics] of [
  [
    "Ookla",
    "ookla",
    {
      durationSeconds: "Test duration seconds",
      downloadedBytes: "Downloaded bytes",
      uploadedBytes: "Uploaded bytes",
    },
  ],
  [
    "Apple networkQuality",
    "networkQuality",
    {
      transportLatencyMs: "Transport latency ms",
      securityLatencyMs: "Security latency ms",
      httpLatencyMs: "HTTP latency ms",
      downloadedBytes: "Downloaded bytes",
      uploadedBytes: "Uploaded bytes",
      downloadFlows: "Download flows",
      uploadFlows: "Upload flows",
    },
  ],
] as const) {
  for (const [key, label] of Object.entries(metrics))
    extra(`${prefix} ${label}`, `${section}.${key}`, "number");
}
historyColumns.push(
  { header: "Schema version", value: (r) => r.schemaVersion },
  { header: "Measurement valid", value: (r) => String(r.validity.valid) },
  { header: "Validity reasons", value: (r) => r.validity.reasons.join(" | ") },
);

export function historyCsv(results: Result[]) {
  const quote = (s: string) =>
    /[;"\r\n]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
  return (
    "\uFEFF" +
    [
      historyColumns.map((c) => quote(c.header)).join(";"),
      ...results.map((r) =>
        historyColumns
          .map((c) => {
            const v = c.value(r);
            return quote(
              typeof v === "number"
                ? String(v).replace(".", ",")
                : formatCell(v),
            );
          })
          .join(";"),
      ),
    ].join("\r\n") +
    "\r\n"
  );
}
