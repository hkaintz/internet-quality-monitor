import { formatCell } from "./tsv.js";
import type { LatencyMonitorResult } from "../measurement/monitor-types.js";
import { monitorTargets } from "../measurement/monitor-stats.js";

export function monitorCsv(results: LatencyMonitorResult[]) {
  const format = (value: string | number | null | undefined) => {
    const cell =
      typeof value === "number"
        ? String(value).replace(".", ",")
        : formatCell(value);
    return /[;"\r\n]/.test(cell)
      ? '"' + cell.replaceAll('"', '""') + '"'
      : cell;
  };
  const names = [
    "Date",
    "Time",
    "Started at ISO",
    "Ended at ISO",
    "Provider",
    "Tariff download Mbps",
    "Tariff upload Mbps",
    "Configured duration min",
    "Duration seconds",
    "Interval seconds",
    "Initial activity",
    "Note",
    "Status",
    "Valid",
    "Termination",
    "Measurement ID",
    "Manual issues",
    "Issues per hour",
    "Interface",
    "Connection type",
    "Gateway",
    "SSID",
    "RSSI dBm",
    "VPN hint",
    "Activity changes",
    "Network events",
    "Warnings",
    "Errors",
  ];
  const metrics = {
    latestMs: "Latest ms",
    minMs: "Minimum ms",
    averageMs: "Average ms",
    medianMs: "Median ms",
    p95Ms: "P95 ms",
    p99Ms: "P99 ms",
    maxMs: "Maximum ms",
    stddevMs: "Standard deviation ms",
    sent: "Packets sent",
    received: "Packets received",
    lost: "Packets lost",
    lossPercent: "Packet loss %",
    spikes50: "Above 50 ms",
    spikes100: "Above 100 ms",
    spikes200: "Above 200 ms",
    spikes500: "Above 500 ms",
    spikesPerHour: "Spikes per hour",
    lossesPerHour: "Losses per hour",
    maxConsecutiveLoss: "Maximum consecutive losses",
    longestLossSeconds: "Longest loss period seconds",
    excludedSamples: "Excluded probes",
  } as const;
  const keys = Object.keys(metrics) as (keyof typeof metrics)[];
  const thresholds = [50, 100, 200, 500] as const;
  for (const id of monitorTargets)
    names.push(
      ...keys.map((k) => `${id} ${metrics[k]}`),
      ...thresholds.map((t) => `${id} Above ${t} ms %`),
    );
  const rows = results.map((r) => {
    const m = r.metadata;
    const date = new Date(m.startedAt);
    const tz = { timeZone: "Europe/Vienna" };
    const row: (string | number | null | undefined)[] = [
      date.toLocaleDateString("de-AT", {
        ...tz,
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
      }),
      date.toLocaleTimeString("de-AT", tz),
      m.startedAt,
      m.endedAt,
      m.provider,
      m.tariffDownloadMbps,
      m.tariffUploadMbps,
      r.monitor.durationMinutes,
      m.durationSeconds,
      r.monitor.intervalSeconds,
      r.monitor.initialActivity,
      r.monitor.note,
      r.validity.status,
      String(r.validity.valid),
      r.termination,
      m.id,
      r.issueCount,
      r.issuesPerHour,
      r.network?.interface,
      r.network?.connectionType,
      r.network?.gateway,
      r.network?.ssid,
      r.network?.rssiDbm,
      r.network?.vpn,
      r.activityChanges.length,
      r.events.length,
      r.warnings.join(" | "),
      r.errors.join(" | "),
    ];
    for (const id of monitorTargets) {
      const stats = r.statistics[id];
      row.push(
        ...keys.map((k) => stats?.[k]),
        ...thresholds.map((t) => stats?.overPercent[t]),
      );
    }
    return row.map(format).join(";");
  });
  return (
    "\uFEFF" + [names.map(format).join(";"), ...rows].join("\r\n") + "\r\n"
  );
}
