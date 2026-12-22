import type { TargetId } from "../types.js";
import type { MonitorSegment } from "./monitor-types.js";
import { monitorTargets } from "./monitor-stats.js";

const availabilityStates = [
  "available", "uncertain", "external-only", "including-gateway", "gateway-unknown",
] as const;
export type AvailabilityState = (typeof availabilityStates)[number];
export interface AvailabilityPeriod {
  start: number;
  end: number;
  state: AvailabilityState;
}
export interface Outage {
  start: number;
  end: number;
  durationSeconds: number;
  ongoing: boolean;
  targets: TargetId[];
  periods: AvailabilityPeriod[];
}
export interface Availability {
  periods: AvailabilityPeriod[];
  outages: Outage[];
  outageCount: number;
  outageSeconds: number;
  longestSeconds: number;
  availableSeconds: number;
  unknownSeconds: number;
  percent: number | null;
}

type ProbeWindow = { start: number; end: number; received: boolean };
const epsilon = 0.000001;
export const isOutage = (state: AvailabilityState) =>
  state === "external-only" || state === "including-gateway" || state === "gateway-unknown";

function windows(segments: MonitorSegment[], id: TargetId, interval: number, elapsed: number) {
  const result: ProbeWindow[] = [];
  for (const segment of segments) {
    if (segment.id !== id) continue;
    const samples = segment.samples;
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i]!;
      const t = sample.timeSeconds;
      if (sample.monitorExclusion || t === null) continue;
      const next = samples[i + 1]?.timeSeconds;
      // Use the next actual send for a regularly spaced stream. A missing send
      // or a gap longer than normal jitter does not extend an observation.
      const end = Math.min(elapsed, segment.endedSeconds,
        next != null && next >= t && next - t <= interval + 0.25 ? next : t + interval);
      const start = Math.max(0, t, segment.startedSeconds);
      if (end > start) result.push({start, end, received: sample.latencyMs !== null});
    }
  }
  return result.sort((a, b) => a.start - b.start);
}

export function availabilityOf(
  segments: MonitorSegment[], interval: number, elapsed: number, active = true,
  responseTimeoutSeconds = 2,
): Availability {
  const series = monitorTargets.map(id => windows(segments, id, interval, elapsed));
  const indices = [0, 0, 0];
  const periods: AvailabilityPeriod[] = [];
  const append = (start: number, end: number, state: AvailabilityState) => {
    const tail = periods.at(-1);
    if (tail?.state === state && start - tail.end < epsilon) tail.end = end;
    else periods.push({start, end, state});
  };
  let at = 0;
  while (at < elapsed) {
    let edge = elapsed;
    const states = series.map((target, i) => {
      let j = indices[i]!;
      while (target[j] && target[j]!.end <= at) j++;
      indices[i] = j;
      const window = target[j];
      if (!window) return undefined;
      const observing = window.start <= at;
      edge = Math.min(edge, observing ? window.end : window.start);
      return observing ? window.received : undefined;
    });
    const [gateway, cloudflare, google] = states;
    const state = cloudflare || google ? "available"
      : cloudflare === false && google === false ? (
          gateway === true ? "external-only"
          : gateway === false ? "including-gateway" : "gateway-unknown"
        ) : "uncertain";
    append(at, edge, state);
    at = edge;
  }
  // Two scheduled samples on both external targets. With asynchronous streams
  // the intersection of two lost slots can be shorter than two full intervals.
  const minimum = 1.5 * interval;
  const outages: Outage[] = [];
  for (let index = 0; index < periods.length;) {
    const first = periods[index]!;
    if (!isOutage(first.state)) {
      index++;
      continue;
    }
    const parts = [first];
    index++;
    while (periods[index] && isOutage(periods[index]!.state))
      parts.push(periods[index++]!);
    const end = parts.at(-1)!.end;
    if (end - first.start < minimum - epsilon) {
      for (const part of parts) part.state = "uncertain";
      continue;
    }
    outages.push({
      start: first.start, end, durationSeconds: end - first.start,
      ongoing: active && elapsed - end <= interval + responseTimeoutSeconds + 0.25 &&
        periods.slice(index).every((part) => part.state === "uncertain"),
      targets: parts.some(part => part.state === "including-gateway")
        ? ["router", "cloudflare", "google"] : ["cloudflare", "google"],
      periods: parts,
    });
  }
  const combined: AvailabilityPeriod[] = [];
  for (const part of periods) {
    const tail = combined.at(-1);
    if (tail?.state === part.state) tail.end = part.end;
    else combined.push({...part});
  }
  return summarizeAvailability(combined, outages, elapsed);
}

export function summarizeAvailability(
  periods: AvailabilityPeriod[], outages: Outage[], elapsed: number,
): Availability {
  const outageSeconds = outages.reduce((sum, item) => sum + item.durationSeconds, 0);
  const availableSeconds = periods.reduce(
    (sum, p) => sum + (p.state === "available" ? p.end - p.start : 0), 0);
  const measured = availableSeconds + outageSeconds;
  return {
    periods, outages, outageCount: outages.length, outageSeconds, availableSeconds,
    longestSeconds: outages.reduce((max, item) => Math.max(max, item.durationSeconds), 0),
    unknownSeconds: Math.max(0, elapsed - measured),
    percent: measured > 0 ? 100 * (availableSeconds / measured) : null,
  };
}

export function clipAvailability(availability: Availability, start: number, end: number) {
  const clip = (periods: AvailabilityPeriod[]) => periods
    .filter(p => p.start < end && p.end > start)
    .map(p => ({...p, start: Math.max(start, p.start), end: Math.min(end, p.end)}));
  return summarizeAvailability(clip(availability.periods), availability.outages
    .filter(o => o.start < end && o.end > start)
    .map(o => {
      const left = Math.max(start, o.start);
      const right = Math.min(end, o.end);
      return {...o, start: left, end: right, durationSeconds: right - left, periods: clip(o.periods)};
    }), Math.max(0, end - start));
}


export function validAvailability(value: Availability) {
  const nonnegative = (n: unknown) =>
    typeof n === "number" && Number.isFinite(n) && n >= 0;
  const period = (p: AvailabilityPeriod) => p &&
    nonnegative(p.start) && nonnegative(p.end) && p.end > p.start &&
    availabilityStates.includes(p.state);
  return value && Array.isArray(value.periods) &&
    value.periods.every((p, index) => period(p) &&
      (index === 0 || p.start >= value.periods[index - 1]!.end)) &&
    Array.isArray(value.outages) &&
    value.outages.every(o => o && nonnegative(o.start) && o.end > o.start &&
      nonnegative(o.end) && nonnegative(o.durationSeconds) &&
      typeof o.ongoing === "boolean" && Array.isArray(o.targets) &&
      o.targets.every(target => monitorTargets.includes(target)) &&
      Array.isArray(o.periods) && o.periods.every(period)) &&
    value.outageCount === value.outages.length &&
    [value.outageSeconds, value.availableSeconds, value.unknownSeconds, value.longestSeconds].every(nonnegative) &&
    (value.percent === null || (nonnegative(value.percent) && value.percent <= 100));
}
