import type { NetworkQualityResult } from "../types.js";
import { numeric, text } from "./speedtest.js";
export function mean(values: unknown): number | null {
  if (!Array.isArray(values)) return numeric(values);
  const valid = values.map(numeric).filter((n): n is number => n !== null);
  return valid.length ? valid.reduce((a, b) => a + b, 0) / valid.length : null;
}
export function parseNetworkQuality(
  raw: string,
  durationSeconds: number,
): NetworkQualityResult {
  let v: any;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new Error("networkQuality returned invalid JSON.");
  }
  if (!v || typeof v !== "object" || v.error_code !== undefined)
    throw new Error(
      `networkQuality failed: ${v?.error_domain ?? "unknown error"} ${v?.error_code ?? ""}`,
    );
  const down = numeric(v.dl_throughput),
    up = numeric(v.ul_throughput),
    rpm = numeric(v.responsiveness);
  if (down === null || up === null || rpm === null || rpm <= 0)
    throw new Error(
      "networkQuality JSON lacks throughput or combined responsiveness.",
    );
  const idle = numeric(v.base_rtt),
    loaded = numeric(v.responsiveness_latency),
    idleRpm = numeric(v.idle_responsiveness);
  const accuracy = (value: unknown) => numeric(value) ?? text(value);
  const derived = ["Capacity: bits/s ÷ 1,000,000 = Mbps."];
  if (loaded === null)
    derived.push(
      "Loaded latency = 60,000 ÷ combined responsiveness RPM; an equivalent round-trip time, not ICMP latency.",
    );
  if (idleRpm === null && idle !== null && idle > 0)
    derived.push("Idle responsiveness RPM = 60,000 ÷ base_rtt milliseconds.");
  derived.push(
    "Transport, TLS, HTTP and loaded HTTP latency are arithmetic means of the corresponding tool sample arrays.",
  );
  return {
    downloadMbps: down / 1e6,
    uploadMbps: up / 1e6,
    idleLatencyMs: idle,
    idleResponsivenessRpm:
      idleRpm ?? (idle !== null && idle > 0 ? 60000 / idle : null),
    responsivenessRpm: rpm,
    loadedLatencyMs: loaded ?? 60000 / rpm,
    classification: text(v.responsiveness_classification),
    transportLatencyMs: mean(v.il_tcp_handshake_443),
    securityLatencyMs: mean(v.il_tls_handshake),
    httpLatencyMs: mean(v.il_h2_req_resp),
    httpLoadedLatencyMs: mean(v.lud_foreign_h2_req_resp),
    downloadAccuracy: accuracy(v.dl_throughput_accuracy),
    uploadAccuracy: accuracy(v.ul_throughput_accuracy),
    idleAccuracy: accuracy(v.base_rtt_accuracy),
    responsivenessAccuracy: accuracy(v.responsiveness_accuracy),
    endpoint: text(v.test_endpoint),
    downloadedBytes: numeric(v.dl_bytes_transferred),
    uploadedBytes: numeric(v.ul_bytes_transferred),
    downloadFlows: numeric(v.dl_flows),
    uploadFlows: numeric(v.ul_flows),
    durationSeconds,
    protocols: v.other?.protocols_seen ?? null,
    derived,
    raw: v,
  };
}
