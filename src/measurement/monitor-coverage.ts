import type { TargetId } from "../types.js";
import type {
  CoverageMetrics,
  MonitorCoverage,
  MonitorEvent,
  MonitorGap,
  MonitorSegment,
} from "./monitor-types.js";
import { monitorTargets } from "./monitor-stats.js";

type Interval = { start: number; end: number };
function intersect(a: Interval[], b: Interval[]) {
  const overlap: Interval[] = [];
  let i = 0,
    j = 0;
  while (i < a.length && j < b.length) {
    const left = a[i]!,
      right = b[j]!;
    const start = Math.max(left.start, right.start);
    const end = Math.min(left.end, right.end);
    if (end > start) overlap.push({ start, end });
    if (left.end < right.end) i++;
    else j++;
  }
  return overlap;
}

function measuredIntervals(
  segments: MonitorSegment[],
  elapsed: number,
  interval: number,
) {
  const intervals: Interval[] = [];
  // Native ping schedules against the actual previous send, so tolerate small
  // scheduling variation within a process without hiding a missed probe.
  const tolerance = Math.min(0.25, interval * 0.25);
  for (const segment of segments) {
    let previous: Interval | undefined;
    for (const sample of segment.samples) {
      if (sample.monitorExclusion || sample.timeSeconds === null) continue;
      const start = Math.max(0, segment.startedSeconds, sample.timeSeconds);
      const end = Math.min(elapsed, segment.endedSeconds, start + interval);
      if (end <= start) continue;
      if (
        previous &&
        start >= previous.start &&
        start <= previous.end + tolerance
      )
        previous.end = Math.max(previous.end, end);
      else {
        previous = { start, end };
        intervals.push(previous);
      }
    }
  }
  const combined: Interval[] = [];
  for (const item of intervals.sort((a, b) => a.start - b.start)) {
    const tail = combined.at(-1);
    if (tail && item.start <= tail.end) tail.end = Math.max(tail.end, item.end);
    else combined.push(item);
  }
  return combined;
}

export function coverageOf(
  segments: MonitorSegment[],
  events: MonitorEvent[],
  elapsed: number,
  interval: number,
) {
  const metrics = (
    intervals: Interval[],
    restarts: number,
  ): CoverageMetrics => {
    const monitored = Math.min(
      elapsed,
      intervals.reduce((sum, value) => sum + value.end - value.start, 0),
    );
    return {
      elapsedSeconds: elapsed,
      monitoredSeconds: monitored,
      unmonitoredSeconds: elapsed - monitored,
      coveragePercent: elapsed > 0 ? (monitored / elapsed) * 100 : null,
      processRestarts: restarts,
    };
  };
  const gaps: MonitorGap[] = [];
  const targets = {} as Record<TargetId, CoverageMetrics>;
  let overlap: Interval[] = [{ start: 0, end: elapsed }];
  let totalRestarts = 0;
  const sleep = events
    .filter((event) => event.kind === "sleep-gap")
    .map((event) => ({
      start: event.sinceSeconds ?? event.seconds,
      end: event.seconds,
    }));
  const uncertain = events.filter(event => event.kind === "binding-uncertain");
  for (const target of monitorTargets) {
    const series = segments
      .filter((segment) => segment.id === target)
      .sort((a, b) => a.startedSeconds - b.startedSeconds);
    const restarts = Math.max(0, series.length - 1);
    totalRestarts += restarts;
    const intervals = measuredIntervals(series, elapsed, interval);
    // Subtract sleep even if an interval from the preceding probe overlaps it.
    const awake: Interval[] = [];
    let left = 0;
    for (const gap of sleep.sort((a, b) => a.start - b.start)) {
      if (gap.start > left) awake.push({ start: left, end: gap.start });
      left = Math.max(left, gap.end);
    }
    if (elapsed > left) awake.push({ start: left, end: elapsed });
    const measured = intersect(intervals, awake);
    targets[target] = metrics(measured, restarts);
    overlap = intersect(overlap, measured);

    let end = 0;
    for (const next of [...measured, { start: elapsed, end: elapsed }]) {
      if (next.start > end + 0.000001) {
        const reasons = new Set<MonitorGap["reasons"][number]>();
        if (sleep.some((value) => value.start < next.start && value.end > end))
          reasons.add("sleep-gap");
        if (uncertain.some(event => (event.sinceSeconds ?? event.seconds) < next.start && event.seconds > end))
          reasons.add("interface-uncertain");
        for (const [index, segment] of series.entries()) {
          const following = series[index + 1];
          if (
            segment.endedSeconds >= end - interval &&
            segment.endedSeconds <= next.start &&
            (following ||
              (segment.endReason && segment.endReason !== "stopped"))
          ) {
            if (following) reasons.add("process-restart");
            if (segment.endReason && segment.endReason !== "stopped")
              reasons.add(segment.endReason);
          }
          if (
            segment.processError &&
            segment.startedSeconds < next.start &&
            segment.endedSeconds >= end
          )
            reasons.add("process-failure");
        }
        if (!reasons.size) reasons.add("not-measuring");
        gaps.push({
          target,
          startSeconds: end,
          endSeconds: next.start,
          reasons: [...reasons],
        });
      }
      end = next.end;
    }
  }
  const coverage: MonitorCoverage = {
    ...metrics(overlap, totalRestarts),
    targets,
  };
  return {
    coverage,
    gaps: gaps.sort((a, b) => a.startSeconds - b.startSeconds),
  };
}
