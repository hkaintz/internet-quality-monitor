import { isIP } from "node:net";
import type { NetworkInfo } from "../types.js";
import { readWifi } from "./network-info.js";
import { ProcessManager } from "./process.js";

export interface InterfacePath extends NetworkInfo {
  interface: string;
  hardwarePort: string | null;
  link: "connected" | "disconnected" | "unknown";
  localIPv4: string | null;
  wanIPv4: string | null;
  internet: "reachable" | "unreachable" | "unknown";
  route: string | null;
  verified: boolean;
  attribution?: "confirmed" | "uncertain" | "paused";
}

export const interfaceName = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z][A-Za-z0-9_.-]{0,14}$/.test(value);

const ipv4 = (value: string | undefined) => value && isIP(value) === 4 ? value : null;

function reader(manager: ProcessManager, signal?: AbortSignal) {
  return async (command: string, args: string[], timeoutMs = 2500) => {
    try {
      return (await manager.run(command, args, { timeoutMs, signal })).stdout;
    } catch (error) {
      if (signal?.aborted) throw error;
      return "";
    }
  };
}

export class InterfaceDiscovery {
  constructor(private manager = new ProcessManager()) {}

  private async ports(read: ReturnType<typeof reader>) {
    const raw = await read("/usr/sbin/networksetup", ["-listallhardwareports"]);
    return new Map(
      Array.from(raw.matchAll(/^Hardware Port: (.+)\r?\nDevice: (\S+)/gm),
        ([, name, device]) => [device!, name!]),
    );
  }

  async list(targets: string[], signal?: AbortSignal) {
    const read = reader(this.manager, signal);
    const [names, ports] = await Promise.all([
      read("/sbin/ifconfig", ["-l"]),
      this.ports(read),
    ]);
    if (!names.trim()) throw new Error("macOS interface discovery is unavailable.");
    return Promise.all(names.trim().split(/\s+/).filter(interfaceName).map(
      (name) => this.check(name, targets, signal, ports),
    ));
  }

  async check(
    name: string,
    targets: string[],
    signal?: AbortSignal,
    knownPorts?: Map<string, string>,
  ): Promise<InterfacePath> {
    if (!interfaceName(name) || !targets.length || targets.some((host) => !ipv4(host)))
      throw new Error("Expected a macOS interface name and IPv4 ping targets.");
    const read = reader(this.manager, signal);
    const [linkInfo, ports] = await Promise.all([
      read("/sbin/ifconfig", [name]),
      knownPorts ?? this.ports(read),
    ]);
    const hardwarePort = ports.get(name) ?? null;
    const connectionType = hardwarePort?.includes("Wi-Fi") ? "Wi-Fi"
      : /ethernet|lan/i.test(hardwarePort ?? "") ? "Ethernet" : hardwarePort;
    const status = /^\s*status:\s*(\w+)/m.exec(linkInfo)?.[1];
    const flags = /flags=\w+<([^>]+)>/.exec(linkInfo)?.[1]?.split(",") ?? [];
    const localIPv4 = ipv4(/^\s*inet\s+(\S+)/m.exec(linkInfo)?.[1]);
    const link = !linkInfo || !flags.includes("UP") || status === "inactive"
      ? "disconnected" : status === "active" || localIPv4 ? "connected" : "unknown";
    const eligible = link === "connected" && localIPv4 &&
      !flags.includes("LOOPBACK") && !flags.includes("POINTOPOINT") &&
      !localIPv4.startsWith("169.254.");
    const paths = eligible ? await Promise.all(targets.map(async (host) => {
      const raw = await read("/sbin/route", ["-n", "get", "-ifscope", name, host]);
      const field = (key: string) => new RegExp(`^\\s*${key}:\\s*(\\S+)`, "m").exec(raw)?.[1];
      const gateway = ipv4(field("gateway"));
      if (field("interface") !== name || !gateway || /\b(REJECT|BLACKHOLE)\b/.test(raw))
        return null;
      return { gateway, route: [host, field("destination"), field("mask"), gateway].join("/") };
    })) : [];
    const gateway = paths[0]?.gateway ?? null;
    const commonGateway = !!gateway && paths.length === targets.length &&
      paths.every((path) => path?.gateway === gateway);
    const gatewayRoute = commonGateway
      ? await read("/sbin/route", ["-n", "get", "-ifscope", name, gateway])
      : "";
    const verified = commonGateway &&
      /^\s*interface:\s*(\S+)/m.exec(gatewayRoute)?.[1] === name &&
      !/\b(REJECT|BLACKHOLE)\b/.test(gatewayRoute);
    const warnings: string[] = [];
    if (!verified) warnings.push("The interface has no verified IPv4 route through a common gateway.");
    const [echo, wifi] = await Promise.all([
      verified ? read("/usr/bin/curl", [
        "-q", "-4", "--interface", `if!${name}`, "--noproxy", "*", "--proto", "=https",
        "--fail", "--silent", "--max-time", "5", "https://api.ipify.org",
      ], 5500) : "",
      connectionType === "Wi-Fi" && link === "connected"
        ? readWifi(this.manager, name, warnings, read, signal, false)
        : { ssid: null, rssiDbm: null },
    ]);
    const wanIPv4 = ipv4(echo.trim());
    return {
      interface: name, hardwarePort, connectionType, link, localIPv4, gateway,
      ...wifi, warnings, verified, wanIPv4,
      route: verified ? paths.map((path) => path!.route).join(",") : null,
      internet: wanIPv4 ? "reachable" : verified ? "unreachable" : "unknown",
    };
  }
}
