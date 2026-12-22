import type {
  PingResult,
  PingStats,
  SharedMeasurement,
  TargetId,
} from "../types.js";

export const monitorDurations = [5, 15, 30, 60, 120] as const;
export const monitorIntervals = [1, 2, 5, 10] as const;
export const activities = [
  "Normal usage",
  "Home office",
  "Teams meeting",
  "Video conference",
  "Gaming",
  "Streaming",
  "Idle",
  "Other",
] as const;
export const issueCategories = [
  "General connection issue",
  "Website loading stalled",
  "Audio interruption",
  "Video interruption",
  "Teams connection issue",
  "Gaming lag",
  "Streaming interruption",
  "Complete connection loss",
  "Other",
] as const;

export type Activity = (typeof activities)[number];
export type IssueCategory = (typeof issueCategories)[number];
export interface MonitorConfig {
  durationMinutes: (typeof monitorDurations)[number] | null;
  intervalSeconds: (typeof monitorIntervals)[number];
  initialActivity: Activity;
  note: string;
}
export interface MonitorMoment {
  at: string;
  seconds: number;
}
export interface ActivityChange extends MonitorMoment {
  activity: Activity;
}
export interface ConnectionIssue extends ActivityChange {
  id: string;
  category: IssueCategory;
  note: string;
}
export interface MonitorEvent extends MonitorMoment {
  kind:
    | "network-change"
    | "disconnected"
    | "reconnected"
    | "sleep-gap"
    | "process-error"
    | "process-restart"
    | "path-change"
    | "binding-uncertain"
    | "internet-lost"
    | "internet-restored";
  details: string;
  // Last known good observation for network changes, or the start of a gap.
  sinceSeconds?: number;
}
export interface NetworkPeriod {
  startedAtSeconds: number;
  endedAtSeconds: number | null;
  attribution: "original" | "changed" | "unknown";
}
export interface MonitorSegment extends Omit<PingResult, "session" | "window"> {
  segmentId?: string;
  stderr?: string;
  endReason?:
    | "stopped"
    | "process-failure"
    | "gateway-change"
    | "network-interface-change";
  startedSeconds: number;
  endedSeconds: number;
  startedAt: string;
  endedAt: string;
  processError: string | null;
  nativeSummary: NonNullable<PingResult["session"]>["nativeSummary"];
}
export interface MonitorStats extends PingStats {
  latestMs: number | null;
  spikes500: number;
  overPercent: Record<50 | 100 | 200 | 500, number | null>;
  spikesPerHour: number | null;
  lossesPerHour: number | null;
  longestLossSeconds: number;
  excludedSamples: number;
}
export interface MonitorGap {
  target: TargetId;
  startSeconds: number;
  endSeconds: number;
  reasons: (
    | "not-measuring"
    | "interface-uncertain"
    | "sleep-gap"
    | "process-failure"
    | "process-restart"
    | "gateway-change"
    | "network-interface-change"
  )[];
}
export interface CoverageMetrics {
  elapsedSeconds: number;
  monitoredSeconds: number;
  unmonitoredSeconds: number;
  coveragePercent: number | null;
  processRestarts: number;
}
export interface MonitorCoverage extends CoverageMetrics {
  targets: Record<TargetId, CoverageMetrics>;
}
export interface LatencyMonitorResult extends SharedMeasurement {
  measurementType: "latency-monitor";
  schemaVersion: 2;
  pingTimingVersion: 2;
  monitoringMethodologyVersion?: 2 | 3;
  parallel?: { groupId: string; interface: string; binding: "macos-ping-b" };
  availability?: import("./monitor-outages.js").Availability;
  coverage?: MonitorCoverage;
  gaps?: MonitorGap[];
  monitor: MonitorConfig;
  activityChanges: ActivityChange[];
  issues: ConnectionIssue[];
  events: MonitorEvent[];
  networkPeriods: NetworkPeriod[];
  segments: MonitorSegment[];
  statistics: Partial<Record<TargetId, MonitorStats>>;
  issueCount: number;
  issuesPerHour: number | null;
  termination:
    "duration" | "stopped" | "cancelled" | "failed" | "interrupted" | null;
}

export function monitorConfig(input: unknown): MonitorConfig {
  const v = input as MonitorConfig | undefined;
  if (
    !v ||
    (v.durationMinutes !== null &&
      !monitorDurations.includes(v.durationMinutes)) ||
    !monitorIntervals.includes(v.intervalSeconds) ||
    !activities.includes(v.initialActivity) ||
    typeof v.note !== "string" ||
    v.note.length > 2000
  )
    throw new Error(
      "Choose a supported duration, interval and activity, and a note of at most 2000 characters.",
    );
  return {
    durationMinutes: v.durationMinutes,
    intervalSeconds: v.intervalSeconds,
    initialActivity: v.initialActivity,
    note: v.note,
  };
}
