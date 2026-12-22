import type {
  PingResult,
  PingSample,
  PingClockSource,
  PingWindow,
  TargetId,
  Config,
} from "../types.js";
import { statistics } from "./statistics.js";
import { ProcessManager, CommandError } from "./process.js";

export type PingClock = {
  epoch: number;
  monotonic: number;
  sleepOffset?: number;
};
export const pingClock = (): PingClock => ({
  epoch: Date.now(),
  monotonic: performance.now(),
});
export const elapsedSeconds = (origin: PingClock) =>
  (performance.now() - origin.monotonic) / 1000 + (origin.sleepOffset ?? 0);

type Moment = { seconds: number; source: PingClockSource };
type Window = { start: number; end: number | null };

export function timestamp(origin: PingClock, seconds: number) {
  const offsetUs = Math.round(seconds * 1e6);
  const millis = Math.floor(offsetUs / 1000);
  const tail = String(offsetUs - millis * 1000).padStart(3, "0");
  return new Date(origin.epoch + millis).toISOString().replace("Z", tail + "Z");
}

function windowTimes(origin: PingClock, window: Window): PingWindow {
  return {
    startedAt: timestamp(origin, window.start),
    endedAt: window.end === null ? null : timestamp(origin, window.end),
    startSeconds: window.start,
    endSeconds: window.end,
  };
}

// Apple prints time of day with microseconds. The child is pinned to UTC; pick
// the day nearest to delivery time so the same session can cross UTC midnight.
function nativeTime(
  line: string,
  elapsed: number,
  origin: PingClock,
): number | null {
  const match = /^(\d\d):(\d\d):(\d\d)\.(\d{6})\s/.exec(line);
  if (!match) return null;
  const [hours, minutes, seconds, micros] = match.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
  ];
  if (hours > 23 || minutes > 59 || seconds > 59) return null;
  const dayMs = 86400000;
  const delivered = origin.epoch + elapsed * 1000;
  let day = Math.floor(delivered / dayMs) * dayMs;
  const timeMs = ((hours * 60 + minutes) * 60 + seconds) * 1000;
  if (day + timeMs - delivered > dayMs / 2) day -= dayMs;
  if (delivered - day - timeMs > dayMs / 2) day += dayMs;
  return ((day + timeMs - origin.epoch) * 1000 + micros) / 1e6;
}

export class PingParser {
  private replies = new Map<number, { latency: number; received: Moment }>();
  private sentTimes = new Map<number, Moment>();
  private highestSequence = -1;
  private lastRequest = -1;
  private cachedSamples: (PingSample | undefined)[] = [];
  private nativeSummary: NonNullable<PingResult["session"]>["nativeSummary"] =
    null;

  constructor(
    private timeoutMs: number,
    private origin = pingClock(),
    private continuous = false,
  ) {}

  line(line: string, elapsed: number, wallClockStable = true) {
    const summary =
      /(\d+) packets transmitted, (\d+) packets received(?:, \+\d+ duplicates?)?(?:, ([\d.]+)% packet loss)?/.exec(
        line,
      );
    if (summary) {
      this.nativeSummary = {
        sent: Number(summary[1]),
        received: Number(summary[2]),
        lossPercent: summary[3] === undefined ? null : Number(summary[3]),
      };
      return;
    }
    const match = /icmp_seq[= ](\d+)/.exec(line);
    if (!match) return;
    const sequence = Number(match[1]);
    const native = wallClockStable
      ? nativeTime(line, elapsed, this.origin)
      : null;
    const request = /\bbytes to /.test(line);
    const time = /\bbytes from .*\btime[=<]\s*([\d.]+)\s*ms/.exec(line);
    const latency = time ? Number(time[1]) : NaN;
    let index = sequence;
    if (this.continuous && sequence < 65536 && this.lastRequest >= 0) {
      index += Math.floor(this.lastRequest / 65536) * 65536;
      if (request && index < this.lastRequest) index += 65536;
      if (!request && index > this.lastRequest && index >= 65536)
        index -= 65536;
      // A very delayed previous-cycle reply can arrive after this number
      // has been reused. Associate by its native reply time minus RTT.
      const prior = this.sentTimes.get(index - 65536);
      const current = this.sentTimes.get(index);
      if (
        !request &&
        prior &&
        current &&
        native !== null &&
        Number.isFinite(latency)
      ) {
        const sent = native - latency / 1000;
        if (Math.abs(sent - prior.seconds) < Math.abs(sent - current.seconds))
          index -= 65536;
      }
    }
    if (request) {
      this.lastRequest = index;
      if (native !== null) {
        this.sentTimes.set(index, { seconds: native, source: "native-ping" });
        this.cachedSamples[index] = undefined;
      }
    }
    this.highestSequence = Math.max(index, this.highestSequence);
    if (!time || /DUP!/.test(line) || this.replies.has(index)) return;
    if (Number.isFinite(latency)) {
      this.cachedSamples[index] = undefined;
      this.replies.set(index, {
        latency,
        received:
          native === null
            ? { seconds: elapsed, source: "stdout-observed" }
            : { seconds: native, source: "native-ping" },
      });
    }
  }

  private samples(
    window?: Window,
    session?: { start: number; end: number },
  ): PingSample[] {
    const count = this.nativeSummary?.sent ?? this.highestSequence + 1;
    const samples = Array.from({ length: count }, (_, index) => {
      const cached = this.cachedSamples[index];
      if (cached) return cached;
      const reply = this.replies.get(index);
      const sent =
        this.sentTimes.get(index) ??
        (reply && {
          seconds: reply.received.seconds - reply.latency / 1000,
          source: "estimated-from-rtt" as const,
        });
      const sample: PingSample = {
        sequence: this.continuous ? index % 65536 : index,
        ...(this.continuous && { sequenceIndex: index }),
        sentAt: sent ? timestamp(this.origin, sent.seconds) : null,
        receivedAt: reply
          ? timestamp(this.origin, reply.received.seconds)
          : null,
        timeSeconds: sent?.seconds ?? null,
        receivedAtSeconds: reply?.received.seconds ?? null,
        sentTimeSource: sent?.source ?? "unavailable",
        receivedTimeSource: reply?.received.source ?? "unavailable",
        reportedRttMs: reply?.latency ?? null,
        latencyMs:
          reply && reply.latency <= this.timeoutMs ? reply.latency : null,
      };
      if (this.continuous) this.cachedSamples[index] = sample;
      return sample;
    });
    if (!window) return samples;

    // Unknown send times can be bounded by neighboring native requests or by
    // the process lifespan. Include a lost probe if its entire bound is inside.
    const following: number[] = [];
    let next = session?.end ?? Infinity;
    for (let i = samples.length - 1; i >= 0; i--) {
      following[i] = next;
      const sample = samples[i]!;
      if (sample.sentTimeSource === "native-ping") next = sample.timeSeconds!;
    }
    let previous = session?.start ?? -Infinity;
    const end = window.end ?? Infinity;
    return samples.map((sample, index) => {
      const sent = sample.timeSeconds;
      const earliest = sent ?? previous;
      const latest = sent ?? following[index]!;
      if (sample.sentTimeSource === "native-ping") previous = sent!;
      const windowMembership: PingSample["windowMembership"] =
        latest < window.start
          ? "before-start"
          : earliest >= end
            ? "at-or-after-end"
            : earliest >= window.start && (window.end === null || latest < end)
              ? "included"
              : "unknown-send-time";
      return { ...sample, windowMembership };
    });
  }

  result(
    id: TargetId,
    host: string,
    raw: string | null,
    window?: Window,
    session?: { start: number; end: number },
    stderr?: string,
    computeStats = true,
  ): PingResult & { stderr?: string } {
    const all = this.samples(window, session);
    const samples = window
      ? all.filter((s) => s.windowMembership === "included")
      : all;
    const stats = statistics(computeStats ? samples : []);
    const warnings: string[] = [];
    const fullStats = window ? statistics(all) : stats;
    const excluded = {
      total: all.length - samples.length,
      beforeStart: all.filter((s) => s.windowMembership === "before-start")
        .length,
      atOrAfterEnd: all.filter((s) => s.windowMembership === "at-or-after-end")
        .length,
      unknownSendTime: all.filter(
        (s) => s.windowMembership === "unknown-send-time",
      ).length,
    };
    if (session && !this.nativeSummary)
      warnings.push(
        `${id}: native ping summary unavailable. Session uses observed sequences.`,
      );
    if (
      this.nativeSummary &&
      computeStats &&
      this.nativeSummary.received !== fullStats.received
    )
      warnings.push(
        `${id}: native summary reports ${this.nativeSummary.received} replies. Session statistics count ${fullStats.received} unique replies within the ${this.timeoutMs} ms timeout.`,
      );
    if (excluded.unknownSendTime)
      warnings.push(
        `${id}: ${excluded.unknownSendTime} probe(s) could not be placed in the Ookla window. They remain in session data.`,
      );
    return {
      id,
      host,
      stats,
      samples,
      raw,
      ...(stderr && { stderr }),
      warnings,
      timeOrigin: new Date(this.origin.epoch).toISOString(),
      ...(session && {
        session: {
          startedAt: timestamp(this.origin, session.start),
          endedAt: timestamp(this.origin, session.end),
          stats: fullStats,
          nativeSummary: this.nativeSummary,
          samples: all,
        },
      }),
      ...(window && {
        window: { ...windowTimes(this.origin, window), excluded },
      }),
    };
  }
}

const nativePingArgs = (
  intervalSeconds: number,
  host: string,
  count: number,
  timeoutSeconds: number,
) => [
  "-n",
  "--apple-print-req",
  "--apple-time",
  "-c",
  String(count),
  "-t",
  String(timeoutSeconds),
  "-i",
  String(intervalSeconds),
  host,
];

export function monitorProbe(
  manager: ProcessManager,
  target: { id: TargetId; host: string; interface?: string },
  intervalSeconds: number,
  timeoutMs: number,
  origin: PingClock,
  stop: AbortSignal,
  failed: (detail: string) => void,
) {
  const parser = new PingParser(timeoutMs, origin, true);
  const started = elapsedSeconds(origin);
  let ended: number | undefined;
  let raw = "";
  let stderr = "";
  const snapshot = (includeRaw = true) =>
    parser.result(
      target.id,
      target.host,
      includeRaw ? raw : null,
      undefined,
      {
        start: started,
        end: ended ?? elapsedSeconds(origin),
      },
      stderr && includeRaw ? stderr : undefined,
      includeRaw,
    );
  const done = manager
    .run(
      "/sbin/ping",
      [
        "-n",
        ...(target.interface ? ["-b", target.interface] : []),
        "--apple-print-req",
        "--apple-time",
        "-i",
        String(intervalSeconds),
        target.host,
      ],
      {
        env: { TZ: "UTC" },
        timeoutMs: null,
        gracefulStop: stop,
        supervise: true,
        streamOutput: true,
        acceptCodes: [0, 2],
        onExit: () => {
          ended = elapsedSeconds(origin);
        },
        onStdout: (chunk) => {
          raw += chunk;
        },
        onStderr: (chunk) => {
          const tail = stderr.slice(-16) + chunk;
          stderr += chunk;
          if (/sendto:|sendmsg:|socket:/.test(tail))
            failed("Native ping could not send a probe.");
        },
        onLine: (line) => {
          const observed = elapsedSeconds(origin);
          parser.line(
            line,
            observed,
            Math.abs(Date.now() - (origin.epoch + observed * 1000)) < 100,
          );
        },
      },
    )
    .then(
      () => {
        if (!stop.aborted) failed("Native ping exited unexpectedly.");
      },
      (error) => {
        failed(
          error instanceof Error
            ? error.message.split("\n")[0]!
            : String(error),
        );
      },
    )
    .then(() => {
      ended ??= elapsedSeconds(origin);
    });
  return {
    snapshot,
    done,
    started,
    get ended() {
      return ended ?? elapsedSeconds(origin);
    },
  };
}

export async function ping(
  manager: ProcessManager,
  target: { id: TargetId; host: string },
  config: Config["ping"],
  durationSeconds: number,
  signal: AbortSignal,
  onLive: (result: PingResult) => void,
  load?: { stopped: AbortSignal; window: Window },
  origin = pingClock(),
): Promise<PingResult> {
  const parser = new PingParser(config.responseTimeoutMs, origin);
  const elapsed = () => elapsedSeconds(origin);
  const count =
    Math.max(1, Math.ceil(durationSeconds / config.intervalSeconds)) +
    (load
      ? Math.ceil(config.responseTimeoutMs / 1000 / config.intervalSeconds) + 2
      : 0);
  const timeoutSeconds = Math.max(
    1,
    Math.ceil(
      (count - 1) * config.intervalSeconds + config.responseTimeoutMs / 1000,
    ),
  );
  const graceful = new AbortController();
  const endWindow = () => {
    drain = setTimeout(() => graceful.abort(), config.responseTimeoutMs);
  };
  let drain: NodeJS.Timeout | undefined;
  load?.stopped.addEventListener("abort", endWindow, { once: true });
  if (load?.stopped.aborted) endWindow();
  const start = elapsed();
  let end: number | undefined;
  const result = (raw: string) =>
    parser.result(target.id, target.host, raw, load?.window, {
      start,
      end: end ?? elapsed(),
    });
  try {
    const output = await manager.run(
      "/sbin/ping",
      nativePingArgs(
        config.intervalSeconds,
        target.host,
        count,
        timeoutSeconds,
      ),
      {
        env: { TZ: "UTC" },
        signal,
        gracefulStop: graceful.signal,
        timeoutMs: (timeoutSeconds + 5) * 1000,
        acceptCodes: [0, 2],
        onExit: () => {
          end = elapsed();
        },
        onLine: (line) => {
          const observed = elapsed();
          const stable =
            Math.abs(Date.now() - (origin.epoch + observed * 1000)) < 100;
          parser.line(line, observed, stable);
          onLive(parser.result(target.id, target.host, "", load?.window));
        },
      },
    );
    return result(output.stdout + output.stderr);
  } catch (error) {
    if (error instanceof CommandError)
      onLive(result(error.output.stdout + error.output.stderr));
    throw error;
  } finally {
    clearTimeout(drain);
    load?.stopped.removeEventListener("abort", endWindow);
  }
}
