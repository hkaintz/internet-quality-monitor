import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { batchPlan, MeasurementBatch } from "../src/measurement/batch.js";
import { MeasurementRunner } from "../src/measurement/runner.js";
import { ProcessManager } from "../src/measurement/process.js";
import type { Config, NetworkInfo } from "../src/types.js";

const config = await loadConfig();
const configured: Config = {
  ...config,
  providers: {
    a1: {
      label: "A1",
      expectedSsids: ["A1-example"],
      downloadMbps: 100,
      uploadMbps: 20,
    },
    magenta: {
      label: "Magenta",
      expectedSsids: ["Magenta-example"],
      downloadMbps: 100,
      uploadMbps: 20,
    },
    drei: {
      label: "Drei",
      expectedSsids: ["Drei-example"],
      downloadMbps: 150,
      uploadMbps: 30,
    },
  },
  speedtest: { ...config.speedtest, serverId: 73500 },
  ping: { ...config.ping, idleDurationSeconds: 1 },
  cooldownSeconds: 0,
};

test("Test all uses configured SSIDs and tariffs and rejects ambiguous targets", () => {
  const plan = batchPlan(configured);
  assert.deepEqual(
    plan.map((p) => [p.provider, p.ssid, p.downloadMbps, p.uploadMbps]),
    [
      ["a1", "A1-example", 100, 20],
      ["magenta", "Magenta-example", 100, 20],
      ["drei", "Drei-example", 150, 30],
    ],
  );
  const invalid = structuredClone(configured);
  invalid.providers.drei.expectedSsids = ["A1-example"];
  assert.throws(() => batchPlan(invalid), /distinct/);
});

test("series measures each verified provider in order and reconnects to starting Wi-Fi", async () => {
  let ssid = "A1-example";
  let locked = false;
  const measured: string[] = [];
  const joins: string[] = [];
  const network = async (): Promise<NetworkInfo> => ({
    interface: "en0",
    gateway: "192.0.2.1",
    ssid,
    connectionType: "Wi-Fi",
    rssiDbm: null,
    warnings: [],
  });
  const tools = async () => ({ ready: true, versions: {}, issues: [] });
  class Commands extends ProcessManager {
    override async run(
      command: string,
      args: string[],
      options: import("../src/measurement/process.js").CommandOptions = {},
    ) {
      assert.ok(locked);
      let stdout = "";
      if (command === "/usr/sbin/networksetup") {
        assert.equal(args.length, 3);
        ssid = args[2]!;
        joins.push(ssid);
      } else if (command === "/sbin/ping") {
        await new Promise((resolve) => setTimeout(resolve, 20));
        options.onLine?.("64 bytes to x: icmp_seq=0");
        options.onLine?.("64 bytes from x: icmp_seq=0 ttl=58 time=12 ms");
        options.onLine?.("1 packets transmitted, 1 packets received");
      } else if (command === "speedtest") {
        await new Promise((resolve) => setTimeout(resolve, 35));
        stdout = JSON.stringify({
          type: "result",
          server: { id: 73500 },
          download: { bandwidth: 100 },
          upload: { bandwidth: 20 },
        });
      } else if (command === "/usr/bin/networkQuality") {
        stdout = JSON.stringify({
          dl_throughput: 100,
          ul_throughput: 20,
          responsiveness: 100,
        });
      } else assert.fail(command);
      return { stdout, stderr: "", code: 0, durationSeconds: 1 };
    }
  }
  const manager = new Commands();
  const runner = new MeasurementRunner(
    manager,
    network,
    tools,
    async () => {
      throw new Error("A batch must already hold the lock.");
    },
    async (result) => {
      assert.equal(
        result.network?.ssid,
        configured.providers[result.metadata.provider].expectedSsids[0],
      );
      assert.equal(result.validity.status, "successful");
      measured.push(result.metadata.provider);
    },
  );
  let finish: (() => void) | undefined;
  const batch = new MeasurementBatch(
    runner,
    (status) => {
      if (!status.active) finish?.();
    },
    manager,
    network,
    async () => {
      locked = true;
      return async () => {
        locked = false;
      };
    },
    tools,
  );
  const completed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  batch.start(configured);
  await completed;
  assert.equal(batch.status?.stage, "completed", batch.status?.message);
  assert.deepEqual(measured, ["a1", "magenta", "drei"]);
  assert.deepEqual(joins, ["Magenta-example", "Drei-example", "A1-example"]);
  assert.equal(locked, false);
});

test("batch measurement rejects an unavailable SSID before issuing any test commands", async () => {
  const runner = new MeasurementRunner(
    undefined,
    async () => ({
      interface: "en0",
      gateway: "192.0.2.1",
      ssid: null,
      connectionType: "Wi-Fi",
      rssiDbm: null,
      warnings: [],
    }),
    async () => ({ ready: true, versions: {}, issues: [] }),
    undefined,
    async () => {},
  );
  runner.start(
    { provider: "a1", downloadMbps: 100, uploadMbps: 20 },
    configured,
    { expectedSsid: "A1-example" },
  );
  await runner.waitForCompletion();
  assert.equal(runner.result?.validity.status, "invalid");
  assert.match(runner.result?.errors[0] ?? "", /could not be verified/);
});
