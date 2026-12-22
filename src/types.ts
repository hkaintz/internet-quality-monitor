export type Provider = "magenta" | "drei" | "a1";
export type TargetId = "router" | "cloudflare" | "google";
export interface Config {
  port: number;
  measurementsDirectory?: string;
  providers: Record<
    Provider,
    {
      label: string;
      downloadMbps: number | null;
      uploadMbps: number | null;
      expectedSsids: string[];
    }
  >;
  speedtest: { serverId: number | null; timeoutSeconds: number };
  ping: {
    idleDurationSeconds: number;
    intervalSeconds: number;
    responseTimeoutMs: number;
    targets: { id: Exclude<TargetId, "router">; host: string }[];
  };
  networkQuality: { timeoutSeconds: number };
  cooldownSeconds: number;
  locale: string;
  timezone: string;
}
export interface NetworkInfo {
  interface: string | null;
  gateway: string | null;
  ssid: string | null;
  connectionType: string | null;
  rssiDbm: number | null;
  vpn?: "tunnel-route" | "unknown";
  warnings: string[];
}
export type PingClockSource =
  "native-ping" | "stdout-observed" | "estimated-from-rtt" | "unavailable";
export interface PingWindow {
  startedAt: string;
  endedAt: string | null;
  startSeconds: number;
  endSeconds: number | null;
}
export interface PingSample {
  sequence: number;
  sequenceIndex?: number;
  sentAt?: string | null;
  receivedAt?: string | null;
  timeSeconds: number | null;
  sentTimeSource?: PingClockSource;
  receivedTimeSource?: PingClockSource;
  reportedRttMs?: number | null;
  monitorExclusion?:
    "sleep-gap" | "process-error" | "pending-at-stop" | "after-stop" | "interface-uncertain";
  windowMembership?:
    "included" | "before-start" | "at-or-after-end" | "unknown-send-time";
  latencyMs: number | null;
  receivedAtSeconds: number | null;
}
export interface PingStats {
  sent: number | null;
  received: number | null;
  lost: number | null;
  lossPercent: number | null;
  minMs: number | null;
  averageMs: number | null;
  medianMs: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  maxMs: number | null;
  stddevMs: number | null;
  spikes50: number | null;
  spikes100: number | null;
  spikes200: number | null;
  maxConsecutiveLoss: number | null;
}
export interface PingResult {
  id: TargetId;
  host: string | null;
  timeOrigin?: string;
  session?: {
    startedAt: string;
    endedAt: string;
    stats: PingStats;
    nativeSummary: {
      sent: number;
      received: number;
      lossPercent: number | null;
    } | null;
    samples: PingSample[];
  };
  window?: PingWindow & {
    excluded: {
      total: number;
      beforeStart: number;
      atOrAfterEnd: number;
      unknownSendTime: number;
    };
  };
  stats: PingStats;
  samples: PingSample[];
  raw: string | null;
  warnings: string[];
}
export interface Comparison {
  id: TargetId;
  medianIncreaseMs: number | null;
  averageIncreaseMs: number | null;
  p95IncreaseMs: number | null;
  lossIncreasePoints: number | null;
}
export interface OoklaResult {
  downloadMbps: number | null;
  uploadMbps: number | null;
  idleLatencyMs: number | null;
  idleJitterMs: number | null;
  downloadLatencyMs: number | null;
  downloadJitterMs: number | null;
  uploadLatencyMs: number | null;
  uploadJitterMs: number | null;
  packetLossPercent: number | null;
  serverId: number | null;
  serverName: string | null;
  serverLocation: string | null;
  serverHost: string | null;
  durationSeconds: number | null;
  downloadedBytes: number | null;
  uploadedBytes: number | null;
  raw: unknown;
}
export interface NetworkQualityResult {
  downloadMbps: number | null;
  uploadMbps: number | null;
  idleLatencyMs: number | null;
  idleResponsivenessRpm: number | null;
  responsivenessRpm: number | null;
  loadedLatencyMs: number | null;
  classification: string | null;
  transportLatencyMs: number | null;
  securityLatencyMs: number | null;
  httpLatencyMs: number | null;
  httpLoadedLatencyMs: number | null;
  downloadAccuracy: string | number | null;
  uploadAccuracy: string | number | null;
  idleAccuracy: string | number | null;
  responsivenessAccuracy: string | number | null;
  endpoint: string | null;
  downloadedBytes: number | null;
  uploadedBytes: number | null;
  downloadFlows: number | null;
  uploadFlows: number | null;
  durationSeconds: number | null;
  protocols: unknown;
  derived: string[];
  raw: unknown;
}
export type PhaseId =
  "idle" | "speedtest" | "cooldown" | "networkQuality" | "prepare";
export type PhaseStatus =
  "pending" | "running" | "completed" | "failed" | "cancelled";
export interface Phase {
  id: PhaseId;
  label: string;
  status: PhaseStatus;
  startedAt: string | null;
  endedAt: string | null;
}
export interface MeasurementInput {
  provider: Provider;
  downloadMbps: number | null;
  uploadMbps: number | null;
  confirmSsidMismatch?: boolean;
}
export interface SharedMeasurement {
  schemaVersion?: number;
  pingTimingVersion?: 2;
  provenance?: {
    source: "excel" | "csv" | "tsv";
    filename: string | null;
    importedAt: string;
    originalTimestamp: string;
    rawPingSamplesAvailable: false;
    rawToolResponsesAvailable: false;
  };
  metadata: {
    id: string;
    startedAt: string;
    endedAt: string | null;
    durationSeconds: number | null;
    provider: Provider;
    tariffDownloadMbps: number | null;
    tariffUploadMbps: number | null;
    macOSVersion: string | null;
    tools: Record<string, string>;
    methodology: Config | null;
  };
  network: NetworkInfo | null;
  networkChecks: { phase: string; at: string; network: NetworkInfo }[];
  warnings: string[];
  errors: string[];
  validity: {
    valid: boolean;
    status:
      | "running"
      | "successful"
      | "incomplete"
      | "failed"
      | "cancelled"
      | "invalid"
      | "interrupted";
    reasons: string[];
  };
}
export interface Result extends SharedMeasurement {
  measurementType?: "quality-test";
  idlePing: PingResult[];
  ookla: OoklaResult | null;
  loadedPing: PingResult[];
  comparisons: Comparison[];
  networkQuality: NetworkQualityResult | null;
  rawTools: Record<string, unknown> | null;
  phases: Phase[];
}
export type MeasurementResult =
  Result | import("./measurement/monitor-types.js").LatencyMonitorResult;
export function isLatencyMonitor(
  result: MeasurementResult,
): result is import("./measurement/monitor-types.js").LatencyMonitorResult {
  return result.measurementType === "latency-monitor";
}
export interface Progress {
  result: Result;
  live?: {
    target?: string;
    mode?: string;
    stats?: PingStats;
    downloadMbps?: number;
    uploadMbps?: number;
  };
}
