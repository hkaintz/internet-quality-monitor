import type { PingSample, TargetId } from "../types.js";
import type {
  LatencyMonitorResult,
  MonitorSegment,
  MonitorStats,
} from "./monitor-types.js";
import { statistics } from "./statistics.js";

export const monitorTargets: TargetId[] = ["router", "cloudflare", "google"];
export const perHour = (count: number, seconds: number) =>
  seconds > 0 ? (count * 3600) / seconds : null;

export function assessSegment(
  segment: MonitorSegment,
  result: LatencyMonitorResult,
) {
  const cutoff =
    segment.endedSeconds -
    (result.metadata.methodology?.ping.responseTimeoutMs ?? 2000) / 1000;
  const gaps = result.events.filter((event) =>
    event.kind === "sleep-gap" || event.kind === "binding-uncertain",
  );
  return segment.samples.map((sample) => {
    const t = sample.timeSeconds;
    if (sample.monitorExclusion === "after-stop") return sample;
    const gap = t === null ? undefined : gaps.find((gap) =>
      t >= (gap.sinceSeconds ?? gap.seconds) && t < gap.seconds,
    );
    if (gap) return {
      ...sample,
      monitorExclusion: gap.kind === "sleep-gap" ? "sleep-gap" as const : "interface-uncertain" as const,
    };
    if (sample.latencyMs === null && (t === null || t > cutoff)) {
      return {
        ...sample,
        monitorExclusion: segment.processError
          ? ("process-error" as const)
          : ("pending-at-stop" as const),
      };
    }
    return sample;
  });
}

export function monitorStatistics(
  segments: MonitorSegment[],
  interval: number,
  seconds: number,
) {
  const result: Partial<Record<TargetId, MonitorStats>> = {};
  for (const id of monitorTargets) {
    const series = segments.filter((segment) => segment.id === id);
    if (!series.length) continue;
    const all = series.flatMap((segment) => segment.samples);
    const included = all.filter((sample) => !sample.monitorExclusion);
    const stats = statistics(included);
    const spikes500 = included.reduce(
      (count, sample) => count + Number((sample.latencyMs ?? 0) > 500),
      0,
    );
    let maximum = 0;
    for (const segment of series) {
      let consecutive = 0;
      for (const sample of segment.samples) {
        consecutive =
          sample.latencyMs === null && !sample.monitorExclusion
            ? consecutive + 1
            : 0;
        maximum = Math.max(maximum, consecutive);
      }
    }
    const percent = (count: number) =>
      stats.received ? (count / stats.received) * 100 : null;
    result[id] = {
      ...stats,
      maxConsecutiveLoss: maximum,
      latestMs: included.at(-1)?.latencyMs ?? null,
      spikes500,
      overPercent: {
        50: percent(stats.spikes50!),
        100: percent(stats.spikes100!),
        200: percent(stats.spikes200!),
        500: percent(spikes500),
      },
      spikesPerHour: perHour(stats.spikes50!, seconds),
      lossesPerHour: perHour(stats.lost!, seconds),
      longestLossSeconds: maximum * interval,
      excludedSamples: all.length - included.length,
    };
  }
  return result;
}

export type ChartPoint = [seconds: number, latency: number | null];
export function chartSeries(
  segments: MonitorSegment[],
  start: number,
  end: number,
  buckets = 140,
  interval?: number,
) {
  const bucketSize = Math.max((end - start) / buckets, 0.001);
  return monitorTargets.map((id) => {
    const bins = new Map<
      number,
      {
        first?: ChartPoint;
        max?: ChartPoint;
        last?: ChartPoint;
        loss?: ChartPoint;
      }
    >();
    const gaps: number[] = [];
    for (const segment of segments) {
      if (segment.id !== id || segment.endedSeconds < start) continue;
      let previous: number | undefined;
      for (const sample of segment.samples) {
        const t = sample.timeSeconds;
        if (sample.monitorExclusion || t === null || t < start || t > end)
          continue;
        if (interval && previous !== undefined && t - previous > interval + 0.25) gaps.push(t);
        previous = t;
        const bin = Math.min(buckets - 1, Math.floor((t - start) / bucketSize));
        const values = bins.get(bin) ?? {};
        const point: ChartPoint = [t, sample.latencyMs];
        if (sample.latencyMs === null) values.loss ??= point;
        else {
          values.first ??= point;
          values.last = point;
          if (!values.max || sample.latencyMs > values.max[1]!)
            values.max = point;
        }
        bins.set(bin, values);
      }
    }
    return {
      id,
      breaks: segments
        .filter(
          (segment) =>
            segment.id === id &&
            segment.startedSeconds > start &&
            segment.startedSeconds < end,
        )
        .map((segment) => segment.startedSeconds)
        .concat(gaps)
        .sort((a, b) => a - b)
        .slice(-200),
      points: [...bins.values()]
        .flatMap((values) => [...new Set(Object.values(values))])
        .sort((a, b) => a[0] - b[0]),
    };
  });
}

export function aroundIssue(result: LatencyMonitorResult, id: string) {
  const issue = result.issues.find((event) => event.id === id);
  if (!issue) throw new Error("Connection issue not found.");
  const samples = result.segments.flatMap((segment) =>
    segment.samples
      .filter(
        (sample: PingSample) =>
          sample.timeSeconds !== null &&
          Math.abs(sample.timeSeconds - issue.seconds) <= 10,
      )
      .map((sample) => ({
        target: segment.id,
        host: segment.host,
        segmentId: segment.segmentId,
        ...sample,
      })),
  );
  return {
    issue,
    samples: samples.sort((a, b) => a.timeSeconds! - b.timeSeconds!),
  };
}
