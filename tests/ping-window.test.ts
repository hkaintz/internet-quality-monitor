import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PingParser } from "../src/measurement/ping.js";

const origin = { epoch: Date.parse("2026-12-03T09:46:46Z"), monotonic: 0 };
const fixture = await readFile(
  new URL("../../tests/fixtures/ping-timed-macos.txt", import.meta.url),
  "utf8",
);

test("buffered native output preserves ~501 ms timing, RTT and out-of-order replies", () => {
  const parser = new PingParser(2000, origin);
  // All lines arrive together, including the native send and receive lines.
  for (const line of fixture.split("\n")) parser.line(line, 7.5);
  const result = parser.result(
    "cloudflare",
    "1.1.1.1",
    fixture,
    { start: 1, end: 4.9 },
    { start: 0.1, end: 7.5 },
  );
  const slow = result.samples.find((sample) => sample.sequence === 3)!;
  assert.equal(slow.sentAt, "2026-12-03T09:46:49.700000Z");
  assert.equal(slow.receivedAt, "2026-12-03T09:46:50.200859Z");
  assert.equal(slow.timeSeconds, 3.7);
  assert.equal(slow.receivedAtSeconds, 4.200859);
  assert.equal(slow.latencyMs, 500.859);
  assert.equal(slow.sentTimeSource, "native-ping");
  assert.equal(slow.receivedTimeSource, "native-ping");
  assert.equal(result.samples.find((s) => s.sequence === 1)?.latencyMs, 1380);
  assert.deepEqual(result.window?.excluded, {
    total: 2,
    beforeStart: 1,
    atOrAfterEnd: 1,
    unknownSendTime: 0,
  });
  assert.equal(result.stats.sent, 4);
  assert.equal(result.stats.received, 3);
  assert.equal(result.stats.lossPercent, 25);
  const lost = result.samples.find((s) => s.sequence === 4)!;
  assert.equal(lost.latencyMs, null);
  assert.equal(lost.reportedRttMs, 2310);
  assert.equal(result.session?.stats.received, 5);
  assert.equal(result.session?.nativeSummary?.received, 6);
  assert.equal(result.session?.nativeSummary?.lossPercent, 0);
  assert.equal(result.session?.samples.length, 6);
  assert.equal(result.session?.samples[5]?.windowMembership, "at-or-after-end");
  assert.equal(result.raw, fixture);
});

test("in-window probes keep delayed replies after exit and exclude sends on the end boundary", () => {
  const p = new PingParser(2000, origin);
  for (const line of fixture.split("\n")) p.line(line, 7.5);
  const r = p.result(
    "google",
    "8.8.8.8",
    fixture,
    { start: 1.7, end: 3.8 },
    { start: 0.1, end: 7.5 },
  );
  assert.deepEqual(
    r.samples.map((s) => s.sequence),
    [1, 2, 3],
  );
  assert.ok(r.samples[2]!.receivedAtSeconds! > r.window!.endSeconds!);
  assert.equal(r.stats.lossPercent, 0);
  const edge = p.result("google", "8.8.8.8", fixture, { start: 1.7, end: 3.7 });
  assert.deepEqual(
    edge.samples.map((s) => s.sequence),
    [1, 2],
  );
});

test("missing send timestamps use RTT estimates only for replies and retain lost probes with unknown timing", () => {
  const p = new PingParser(2000, origin);
  p.line("64 bytes to 1.1.1.1: icmp_seq=0", 3);
  p.line("64 bytes from 1.1.1.1: icmp_seq=0 ttl=58 time=500.859 ms", 3);
  p.line("Request timeout for icmp_seq 1", 3);
  p.line("2 packets transmitted, 1 packets received, 50.0% packet loss", 3);
  const r = p.result(
    "cloudflare",
    "1.1.1.1",
    "",
    { start: 1, end: 2.7 },
    { start: 0, end: 3 },
  );
  assert.equal(r.samples[0]?.sentTimeSource, "estimated-from-rtt");
  assert.equal(r.samples[0]?.receivedTimeSource, "stdout-observed");
  assert.equal(r.samples[0]?.sentAt, "2026-12-03T09:46:48.499141Z");
  assert.equal(r.samples[0]?.receivedAt, "2026-12-03T09:46:49.000000Z");
  const lost = r.session!.samples[1]!;
  assert.equal(lost.sentAt, null);
  assert.equal(lost.timeSeconds, null);
  assert.equal(lost.windowMembership, "unknown-send-time");
  assert.equal(r.window?.excluded.unknownSendTime, 1);
  assert.equal(r.session?.stats.lossPercent, 50);
});

test("a missing request bounded by in-window neighbors stays a loss with no invented time", () => {
  const p = new PingParser(2000, origin);
  p.line("09:46:47.700000 64 bytes to 1.1.1.1: icmp_seq=0", 4);
  p.line("09:46:49.700000 64 bytes to 1.1.1.1: icmp_seq=2", 4);
  p.line("3 packets transmitted, 0 packets received, 100.0% packet loss", 4);
  const r = p.result("router", "192.0.2.1", "", { start: 1, end: 4 });
  assert.equal(r.stats.lost, 3);
  assert.equal(r.samples[1]?.timeSeconds, null);
});

test("parallel processes use one time origin across UTC midnight despite different pipe delivery", () => {
  const clock = { epoch: Date.parse("2026-12-03T23:59:59Z"), monotonic: 0 };
  const a = new PingParser(2000, clock);
  const b = new PingParser(2000, clock);
  for (const [parser, delay] of [
    [a, 2],
    [b, 8],
  ] as const) {
    parser.line("23:59:59.800000 64 bytes to x: icmp_seq=0", delay);
    parser.line(
      "00:00:00.300859 64 bytes from x: icmp_seq=0 ttl=58 time=500.859 ms",
      delay,
    );
  }
  assert.deepEqual(
    a.result("router", "x", "").samples,
    b.result("google", "y", "").samples,
  );
  assert.equal(
    a.result("router", "x", "").samples[0]?.receivedAt,
    "2026-12-04T00:00:00.300859Z",
  );
});
