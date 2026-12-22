import {
  availabilityOf, clipAvailability, isOutage,
  type Availability, type AvailabilityPeriod, type AvailabilityState,
} from "./monitor-outages.js";
import { chartSeries, monitorStatistics } from "./monitor-stats.js";
import type { LatencyMonitorResult } from "./monitor-types.js";

const second = 1000;
const maxDisplayPeriods = 1200;

function relativePath(result: LatencyMonitorResult) {
  return result.networkChecks.at(-1)?.network ?? result.network;
}

export function buildComparison(
  results: LatencyMonitorResult[],
  overlap = false,
  rangeSeconds = 0,
) {
  const sources = results.map(result => {
    const start = Date.parse(result.metadata.startedAt);
    const elapsed = result.metadata.durationSeconds ?? 0;
    return {
      result, start, end: start + elapsed * second,
      elapsed,
    };
  });
  const start = sources.length ? (overlap ? Math.max : Math.min)(...sources.map(s => s.start)) : 0;
  const end = sources.length ? (overlap ? Math.min : Math.max)(...sources.map(s => s.end)) : 0;
  const chartStart = rangeSeconds > 0 ? Math.max(start, end - rangeSeconds * second) : start;
  const display = (periods: AvailabilityPeriod[], origin: number) => {
    const selected = periods
      .filter(p => origin + p.end * second > chartStart && origin + p.start * second < end)
      .map(p => ({
        start: Math.max(chartStart, origin + p.start * second),
        end: Math.min(end, origin + p.end * second),
        state: p.state,
      }));
    // Bounded payload for very long, flapping sessions. Mixed bins are marked
    // uncertain, never substituted with synthetic uptime or downtime.
    if (selected.length <= maxDisplayPeriods) return selected;
    const step = (end - chartStart) / maxDisplayPeriods;
    const bins: AvailabilityPeriod[] = [];
    let cursor = 0;
    for (let bin = 0; bin < maxDisplayPeriods; bin++) {
      const start = chartStart + bin * step;
      const end = start + step;
      while (selected[cursor] && selected[cursor]!.end <= start) cursor++;
      const part = selected[cursor];
      bins.push({
        start, end,
        state: part && part.start <= start && part.end >= end ? part.state : "uncertain",
      });
    }
    return bins;
  };

  const sessions = sources.map(({ result, start: origin, elapsed }) => {
    const interval = result.monitor.intervalSeconds;
    const active = result.validity.status === "running";
    const left = Math.min(elapsed, Math.max(0, (start - origin) / second));
    const right = Math.max(left, Math.min(elapsed, (end - origin) / second));
    const from = Math.min(right, Math.max(left, (chartStart - origin) / second));
    const availability = result.availability ?? availabilityOf(result.segments, interval, elapsed, active);
    const clipped = overlap ? clipAvailability(availability, left, right) : availability;
    const stats = overlap ? monitorStatistics(
      result.segments.map(segment => ({
        ...segment,
        samples: segment.samples.filter(sample => sample.timeSeconds !== null &&
          sample.timeSeconds >= left && sample.timeSeconds < right),
      })), interval, right - left,
    ) : result.statistics;
    const { periods, outages: _outages, ...totals } = clipped;
    return {
      comparison: { origin, availability: clipped },
      data: {
        id: result.metadata.id,
        origin, elapsed, active,
        provider: result.metadata.provider,
        tariff: [result.metadata.tariffDownloadMbps, result.metadata.tariffUploadMbps],
        status: result.validity.status,
        errors: result.errors,
        path: relativePath(result),
        settings: result.monitor,
        activity: result.activityChanges.at(-1)?.activity ?? result.monitor.initialActivity,
        statistics: stats,
        sessionStatistics: result.statistics,
        sessionAvailability: {
          outageCount: availability.outageCount,
          outageSeconds: availability.outageSeconds,
          ongoing: availability.outages.at(-1)?.ongoing ?? false,
        },
        availability: totals,
        displayAggregated: periods.length > maxDisplayPeriods,
        timeline: end > chartStart ? display(periods, origin) : [],
        outages: availability.outages.slice(-100).map(o => ({
          start: origin + o.start * second, end: origin + o.end * second,
          durationSeconds: o.durationSeconds, targets: o.targets, ongoing: o.ongoing,
          classifications: [...new Set(o.periods.map(p => p.state))],
        })),
        series: right > from ? chartSeries(result.segments, from, right, 140, interval).map(series => ({
          id: series.id,
          points: series.points.map(([t, rtt]): [number, number | null] => [origin + t * second, rtt]),
          breaks: series.breaks.map(t => origin + t * second),
        })) : [],
        events: result.events.slice(-200),
        issues: result.issues.slice(-200),
      },
    };
  });
  const simultaneous = simultaneousOutages(sessions.map(s => s.comparison));
  return {
    overlap, start: chartStart, end, comparisonStart: start,
    sessions: sessions.map(({data}, index) => ({...data, ...simultaneous[index]})),
  };
}

function simultaneousOutages(sessions: { origin: number; availability: Availability }[]) {
  const positions = sessions.map(() => 0);
  const series = sessions.map(s => s.availability.periods.map(p => ({
    ...p, start: s.origin + p.start * second, end: s.origin + p.end * second,
  })));
  const bounds = series.flatMap(parts => parts.length ? [parts[0]!.start] : []);
  const metrics = sessions.map(() => ({
    concurrentSeconds: 0, exclusiveSeconds: 0,
    concurrentOutages: 0, exclusiveOutages: 0,
  }));
  const lastConcurrent = sessions.map(() => -Infinity);
  const lastExclusive = sessions.map(() => -Infinity);
  let at = Math.min(...bounds);
  while (Number.isFinite(at)) {
    let edge = Infinity;
    const states = series.map((parts, i): AvailabilityState => {
      let j = positions[i]!;
      while (parts[j] && parts[j]!.end <= at) j++;
      positions[i] = j;
      const part = parts[j];
      if (!part) return "uncertain";
      const inPeriod = part.start <= at;
      edge = Math.min(edge, inPeriod ? part.end : part.start);
      return inPeriod ? part.state : "uncertain";
    });
    if (!Number.isFinite(edge)) break;
    states.forEach((state, index) => {
      if (!isOutage(state)) return;
      const own = metrics[index]!;
      const others = states.filter((_, i) => i !== index);
      if (others.some(isOutage)) {
        own.concurrentSeconds += (edge - at) / second;
        if (lastConcurrent[index] !== at) own.concurrentOutages++;
        lastConcurrent[index] = edge;
      }
      if (others.length && others.every(value => value === "available")) {
        own.exclusiveSeconds += (edge - at) / second;
        if (lastExclusive[index] !== at) own.exclusiveOutages++;
        lastExclusive[index] = edge;
      }
    });
    at = edge;
  }
  return metrics;
}
