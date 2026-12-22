import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  detectNetwork,
  parseWifiRssi,
  parseWifiSsid,
  usableSsid,
  wifiHelperPath,
} from "../src/measurement/network-info.js";
import {
  ProcessManager,
  type CommandOptions,
} from "../src/measurement/process.js";
const raw = await readFile(
  new URL("../../tests/fixtures/wifi-signal-macos.json", import.meta.url),
  "utf8",
);

test("current macOS signal/noise output supplies the RSSI, not noise or another interface", () => {
  assert.equal(parseWifiRssi(raw, "en0"), -55);
  assert.equal(parseWifiRssi(raw, "awdl0"), null);
  assert.equal(parseWifiRssi(raw, "en1"), null);
});
test("missing, redacted, invalid and zero signal values remain unavailable", () => {
  for (const value of [
    "invalid",
    "{}",
    "null",
    raw.replace("-55 dBm / -92 dBm", "<redacted>"),
    raw.replace("-55 dBm / -92 dBm", "0 dBm / -92 dBm"),
    raw.replace("-55 dBm / -92 dBm", "-999 dBm / -92 dBm"),
  ])
    assert.equal(parseWifiRssi(value, "en0"), null);
  const nearby = {
    SPAirPortDataType: [
      {
        spairport_airport_interfaces: [
          {
            _name: "en0",
            spairport_airport_other_local_wireless_networks: [
              { spairport_signal_noise: "-40 dBm / -90 dBm" },
            ],
          },
        ],
      },
    ],
  };
  assert.equal(parseWifiRssi(JSON.stringify(nearby), "en0"), null);
});
class NetworkCommands extends ProcessManager {
  calls: { command: string; args: string[] }[] = [];
  signalError = false;
  override async run(
    command: string,
    args: string[],
    options: CommandOptions = {},
  ) {
    this.calls.push({ command, args });
    if (options.signal?.aborted) throw new Error("Measurement cancelled");
    let stdout = "";
    if (command === "/sbin/route")
      stdout = "gateway: 192.0.2.1\ninterface: en0\n";
    else if (
      command === "/usr/sbin/networksetup" &&
      args[0] === "-listallhardwareports"
    )
      stdout = "Hardware Port: Wi-Fi\nDevice: en0\n";
    else if (command === "/usr/sbin/networksetup")
      stdout = "You are not associated with an AirPort network.";
    else if (command === "/usr/sbin/system_profiler") {
      if (this.signalError) throw new Error("Command timed out");
      stdout = raw;
    } else if (command === wifiHelperPath) {
      stdout = JSON.stringify({interface: "en0", ssid: null, authorization: "notDetermined"});
    } else throw new Error("Unexpected command");
    return { stdout, stderr: "", code: 0, durationSeconds: 0 };
  }
}
test("network detection includes RSSI even when SSID is withheld", async () => {
  const manager = new NetworkCommands();
  const n = await detectNetwork(manager);
  assert.equal(n.rssiDbm, -55);
  assert.equal(n.ssid, null);
  assert.equal(n.connectionType, "Wi-Fi");
  assert.ok(n.warnings.some((w) => w.includes("SSID")));
  assert.ok(!n.warnings.some((w) => w.includes("RSSI")));
});
test("phase route checks skip the slower signal query and do not produce a false RSSI warning", async () => {
  const manager = new NetworkCommands();
  const n = await detectNetwork(manager, undefined, false);
  assert.equal(n.rssiDbm, null);
  assert.ok(
    !manager.calls.some((c) => c.command === "/usr/sbin/system_profiler"),
  );
  assert.ok(!n.warnings.some((w) => w.includes("RSSI")));
});
test("optional signal failure leaves null RSSI and preserves usable route information", async () => {
  const manager = new NetworkCommands();
  manager.signalError = true;
  const n = await detectNetwork(manager);
  assert.equal(n.rssiDbm, null);
  assert.equal(n.gateway, "192.0.2.1");
  assert.ok(n.warnings.some((w) => w.includes("RSSI")));
});

test("SSID helper response must match the routed interface and reject redacted names", () => {
  assert.equal(parseWifiSsid('{"interface":"en0","ssid":"Home Wi-Fi"}', 'en0'), 'Home Wi-Fi');
  assert.equal(parseWifiSsid('{"interface":"en1","ssid":"Other Wi-Fi"}', 'en0'), null);
  for(const ssid of [null, '', '<redacted>', '<private>', '<hidden>', 42]) {
    assert.equal(parseWifiSsid(JSON.stringify({interface:'en0',ssid}), 'en0'), null);
  }
  assert.equal(parseWifiSsid('invalid JSON', 'en0'), null);
  assert.equal(usableSsid(' Wi-Fi with spaces '), ' Wi-Fi with spaces ');
});
