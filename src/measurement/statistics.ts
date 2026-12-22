import type {
  PingSample,
  PingStats,
  PingResult,
  Comparison,
} from "../types.js";
export function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const index = (sorted.length - 1) * p,
    lo = Math.floor(index),
    hi = Math.ceil(index);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (index - lo);
}
export function statistics(samples: PingSample[]): PingStats {
  const values = samples
    .flatMap((s) => (s.latencyMs === null ? [] : [s.latencyMs]))
    .sort((a, b) => a - b);
  const average = values.length
    ? values.reduce((a, b) => a + b, 0) / values.length
    : null;
  let consecutive = 0,
    maximum = 0;
  for (const sample of samples) {
    consecutive = sample.latencyMs === null ? consecutive + 1 : 0;
    maximum = Math.max(maximum, consecutive);
  }
  return {
    sent: samples.length,
    received: values.length,
    lost: samples.length - values.length,
    lossPercent: samples.length
      ? ((samples.length - values.length) / samples.length) * 100
      : null,
    minMs: values[0] ?? null,
    averageMs: average,
    medianMs: percentile(values, 0.5),
    p95Ms: percentile(values, 0.95),
    p99Ms: percentile(values, 0.99),
    maxMs: values.at(-1) ?? null,
    stddevMs:
      average === null
        ? null
        : Math.sqrt(
            values.reduce((sum, n) => sum + (n - average) ** 2, 0) /
              values.length,
          ),
    spikes50: values.filter((n) => n > 50).length,
    spikes100: values.filter((n) => n > 100).length,
    spikes200: values.filter((n) => n > 200).length,
    maxConsecutiveLoss: maximum,
  };
}
export function compare(
  idle: PingResult[],
  loaded: PingResult[],
): Comparison[] {
  const diff = (a: number | null | undefined, b: number | null | undefined) =>
    a == null || b == null ? null : b - a;
  return idle.map((a) => {
    const b = loaded.find((b) => b.id === a.id);
    return {
      id: a.id,
      medianIncreaseMs: diff(a.stats.medianMs, b?.stats.medianMs),
      averageIncreaseMs: diff(a.stats.averageMs, b?.stats.averageMs),
      p95IncreaseMs: diff(a.stats.p95Ms, b?.stats.p95Ms),
      lossIncreasePoints: diff(a.stats.lossPercent, b?.stats.lossPercent),
    };
  });
}
