import type { LatencyMonitorResult } from "./monitor-types.js";
import { chartSeries } from "./monitor-stats.js";

export function monitorView(
  result: LatencyMonitorResult,
  range: number,
  elapsed = result.metadata.durationSeconds ?? 0,
) {
  const start = range > 0 ? Math.max(0, elapsed - range) : 0;
  // Bound marker payload too. The full lists remain available in saved JSON.
  const active = result.validity.status === "running";
  const recent = <T>(list: T[]) => (active ? list.slice(-200) : list);
  const markers = result.issues
    .filter((issue) => issue.seconds >= start)
    .slice(-200);
  return {
    id: result.metadata.id,
    metadata: {
      provider: result.metadata.provider,
      tariffDownloadMbps: result.metadata.tariffDownloadMbps,
      tariffUploadMbps: result.metadata.tariffUploadMbps,
      startedAt: result.metadata.startedAt,
    },
    monitor: result.monitor,
    validity: result.validity,
    termination: result.termination,
    elapsed,
    start,
    range,
    active,
    network: result.networkChecks.at(-1)?.network ?? result.network,
    attribution: result.networkPeriods.at(-1)?.attribution ?? "unknown",
    networkPeriods: result.networkPeriods
      .filter((period) => (period.endedAtSeconds ?? elapsed) >= start)
      .slice(-200),
    activity:
      result.activityChanges.at(-1)?.activity ?? result.monitor.initialActivity,
    activityChanges: recent(result.activityChanges),
    markers,
    issues: recent(result.issues),
    events: recent(result.events),
    issueCount: result.issueCount,
    issuesPerHour: result.issuesPerHour,
    statistics: result.statistics,
    coverage: result.coverage,
    chart: chartSeries(result.segments, start, elapsed).map((series) => ({
      ...series,
      breaks: [
        ...series.breaks,
        ...result.events
          .filter(
            (event) =>
              event.kind === "sleep-gap" &&
              event.seconds > start &&
              event.seconds < elapsed,
          )
          .slice(-200)
          .map((event) => event.seconds),
      ],
    })),
    warnings: result.warnings,
    errors: result.errors,
  };
}

export function monitorRange(value: unknown) {
  const n = Number(value);
  return [0, 60, 300, 900, 1800].includes(n) ? n : 60;
}
