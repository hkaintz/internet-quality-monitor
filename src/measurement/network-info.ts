import type { NetworkInfo } from "../types.js";
import { ProcessManager } from "./process.js";
import { access, mkdtemp, open, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";

const wifiHelperBundle = fileURLToPath(
  new URL("../../native/Internet Quality Monitor Wi-Fi.app", import.meta.url),
);
export const wifiHelperPath = join(wifiHelperBundle, "Contents/MacOS/WifiInfo");

export function usableSsid(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 128)
    return null;
  if (/^\s*<(?:redacted|private|hidden|unknown)>\s*$/i.test(value)) return null;
  return value;
}

export function parseWifiSsid(raw: string, iface: string): string | null {
  try {
    const value = JSON.parse(raw);
    return value?.interface === iface ? usableSsid(value.ssid) : null;
  } catch {
    return null;
  }
}

async function helperWifi(
  manager: ProcessManager,
  iface: string,
  signal?: AbortSignal,
): Promise<{ ssid: string | null; rssiDbm: number | null } | null> {
  try {
    await access(wifiHelperPath, constants.X_OK);
    // Launch Services applies the app's own Location Services authorization.
    // A direct Node child can remain redacted despite the same bundle's grant.
    // Only pipe metadata exists on disk; the response bytes stay in kernel RAM.
    const directory = await mkdtemp(join(tmpdir(), "internet-monitor-wifi-"));
    const pipe = join(directory, "reply");
    let descriptor: Awaited<ReturnType<typeof open>> | undefined;
    try {
      await manager.run("/usr/bin/mkfifo", ["-m", "600", pipe], {
        signal,
        timeoutMs: 5000,
      });
      descriptor = await open(pipe, constants.O_RDWR | constants.O_NONBLOCK);
      await manager.run(
        "/usr/bin/open",
        [
          "-n",
          "-W",
          wifiHelperBundle,
          "--stdout",
          pipe,
          "--stderr",
          "/dev/null",
          "--args",
          "--read",
          iface,
        ],
        { signal, timeoutMs: 5000 },
      );
      const buffer = Buffer.alloc(4096);
      const { bytesRead } = await descriptor.read(
        buffer,
        0,
        buffer.length,
        null,
      );
      const raw = buffer.toString("utf8", 0, bytesRead);
      const data = JSON.parse(raw);
      if (data?.interface !== iface) return null;
      const rssi = data.rssiDbm;
      return {
        ssid: parseWifiSsid(raw, iface),
        rssiDbm:
          Number.isInteger(rssi) && rssi >= -127 && rssi < 0 ? rssi : null,
      };
    } finally {
      await descriptor?.close();
      await rm(directory, { recursive: true, force: true });
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

export function parseWifiRssi(raw: string, iface: string): number | null {
  try {
    const report: unknown = JSON.parse(raw);
    if (!report || typeof report !== "object") return null;
    const sections = (report as Record<string, unknown>).SPAirPortDataType;
    if (!Array.isArray(sections)) return null;
    for (const section of sections) {
      const interfaces = section?.spairport_airport_interfaces;
      if (!Array.isArray(interfaces)) continue;
      const active = interfaces.find((item) => item?._name === iface);
      const signal =
        active?.spairport_current_network_information?.spairport_signal_noise;
      if (typeof signal !== "string") continue;
      // Only the current network on the routed interface, never nearby networks
      // or the noise value after the slash. Zero is not a usable RSSI reading.
      const match = /^\s*(-\d{1,3})\s*dBm(?:\s*\/|\s*$)/.exec(signal);
      if (!match) continue;
      const rssi = Number(match[1]);
      if (rssi >= -127 && rssi < 0) return rssi;
    }
  } catch {
    // macOS may redact or omit Wi-Fi information; keep it unavailable.
  }
  return null;
}

export function networkChanged(a: NetworkInfo, b: NetworkInfo): boolean {
  return (
    a.interface !== b.interface ||
    a.gateway !== b.gateway ||
    (a.ssid !== null && b.ssid !== null && a.ssid !== b.ssid)
  );
}
export async function detectNetwork(
  manager: ProcessManager,
  signal?: AbortSignal,
  includeWifiSignal = true,
  useQuickSignal = false,
): Promise<NetworkInfo> {
  const warnings: string[] = [];
  const read = async (command: string, args: string[], timeoutMs = 5000) => {
    try {
      return (await manager.run(command, args, { signal, timeoutMs })).stdout;
    } catch (e) {
      if (signal?.aborted) throw e;
      warnings.push(e instanceof Error ? e.message : String(e));
      return "";
    }
  };
  const [route, ports] = await Promise.all([
    read("/sbin/route", ["-n", "get", "default"]),
    read("/usr/sbin/networksetup", ["-listallhardwareports"]),
  ]);
  const iface = /interface:\s*(\S+)/.exec(route)?.[1] ?? null,
    gateway = /gateway:\s*([\da-fA-F.:]+)/.exec(route)?.[1] ?? null;
  const port = ports
    .split(/\n\s*\n/)
    .find((block) => block.includes(`Device: ${iface}\n`));
  const hardware = /Hardware Port: (.+)/.exec(port ?? "")?.[1] ?? null;
  const wifi = hardware?.includes("Wi-Fi") ?? false;
  const { ssid, rssiDbm } = wifi && iface
    ? await readWifi(manager, iface, warnings, read, signal, includeWifiSignal, useQuickSignal)
    : { ssid: null, rssiDbm: null };
  if (!iface || !gateway)
    warnings.push("No usable default route was detected.");
  return {
    interface: iface,
    gateway,
    ssid,
    connectionType: wifi
      ? "Wi-Fi"
      : hardware?.includes("Ethernet") || hardware?.includes("LAN")
        ? "Ethernet"
        : hardware,
    rssiDbm,
    warnings,
  };
}


export async function readWifi(
  manager: ProcessManager,
  iface: string,
  warnings: string[],
  read: (command: string, args: string[], timeoutMs?: number) => Promise<string>,
  signal?: AbortSignal,
  includeWifiSignal = true,
  useQuickSignal = true,
) {
  let ssid: string | null = null;
  let rssiDbm: number | null = null;
  const airport = await read("/usr/sbin/networksetup", [
    "-getairportnetwork",
    iface,
  ]);
  ssid = usableSsid(
    /Current (?:Wi-Fi|AirPort) Network: (.+)/.exec(airport)?.[1],
  );
  if (!ssid || useQuickSignal) {
    const wifi = await helperWifi(manager, iface, signal);
    ssid ??= wifi?.ssid ?? null;
    if (useQuickSignal) rssiDbm = wifi?.rssiDbm ?? null;
  }
  if (!ssid)
    warnings.push(
      "Wi-Fi SSID is unavailable. Optional setup: run npm run wifi:setup in Terminal and approve Location Services for Internet Quality Monitor Wi-Fi. Provider changes cannot be fully detected while the SSID is unavailable.",
    );
  if (includeWifiSignal && rssiDbm === null) {
    const report = await read(
      "/usr/sbin/system_profiler",
      [
        "SPAirPortDataType",
        "-json",
        "-detailLevel",
        "basic",
        "-timeout",
        "8",
      ],
      10000,
    );
    rssiDbm = parseWifiRssi(report, iface);
    if (rssiDbm === null)
      warnings.push(
        "Wi-Fi RSSI is unavailable: macOS did not provide a usable signal reading for the active interface.",
      );
  }
  return { ssid, rssiDbm };
}
