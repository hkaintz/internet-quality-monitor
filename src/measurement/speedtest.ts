import type { OoklaResult, Progress } from "../types.js";
export function numeric(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}
export function text(value: unknown): string | null {
  return typeof value === "string" && value.length ? value : null;
}
export function parseOokla(
  raw: string,
  serverId: number,
  durationSeconds: number,
): OoklaResult {
  let value: any;
  try {
    value = JSON.parse(raw);
  } catch {
    try {
      const records = raw
        .split(/\r?\n/)
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line));
      const results = records.filter((record) => record?.type === "result");
      if (results.length !== 1) throw new Error("Expected one final result");
      value = results[0];
    } catch {
      throw new Error(
        "Ookla returned invalid or incomplete JSON. Run speedtest in Terminal to review any pending license/GDPR prompts.",
      );
    }
  }
  if (!value || typeof value !== "object" || value.type !== "result")
    throw new Error("Ookla JSON did not contain a final result.");
  if (numeric(value.server?.id) !== serverId)
    throw new Error(
      `Ookla server mismatch: requested ${serverId}, received ${value.server?.id ?? "unknown"}. Result is invalid.`,
    );
  const down = numeric(value.download?.bandwidth),
    up = numeric(value.upload?.bandwidth);
  if (down === null || up === null)
    throw new Error("Ookla result is missing numeric bandwidth fields.");
  return {
    downloadMbps: (down * 8) / 1e6,
    uploadMbps: (up * 8) / 1e6,
    idleLatencyMs: numeric(value.ping?.latency),
    idleJitterMs: numeric(value.ping?.jitter),
    downloadLatencyMs: numeric(value.download?.latency?.iqm),
    downloadJitterMs: numeric(value.download?.latency?.jitter),
    uploadLatencyMs: numeric(value.upload?.latency?.iqm),
    uploadJitterMs: numeric(value.upload?.latency?.jitter),
    packetLossPercent: numeric(value.packetLoss),
    serverId,
    serverName: text(value.server?.name),
    serverLocation: text(value.server?.location),
    serverHost: text(value.server?.host),
    durationSeconds,
    downloadedBytes: numeric(value.download?.bytes),
    uploadedBytes: numeric(value.upload?.bytes),
    raw: value,
  };
}

export function parseOoklaProgress(line: string): Progress["live"] | null {
  let value: any;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (value?.type !== "download" && value?.type !== "upload") return null;
  const bandwidth = numeric(value[value.type]?.bandwidth);
  if (bandwidth === null) return null;
  return value.type === "download"
    ? { downloadMbps: (bandwidth * 8) / 1e6 }
    : { uploadMbps: (bandwidth * 8) / 1e6 };
}
