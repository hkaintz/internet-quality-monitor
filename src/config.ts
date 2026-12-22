import { readFile, writeFile, rename } from "node:fs/promises";
import { isIP } from "node:net";
import { fileURLToPath } from "node:url";
import type { Config, MeasurementInput } from "./types.js";
export const configPath = fileURLToPath(
  new URL("../../config.json", import.meta.url),
);
export function validateConfig(value: unknown): Config {
  const c = value as Config;
  const number = (v: unknown, min: number, max: number) =>
    typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
  const fail = (message: string): never => {
    throw new Error(`Invalid configuration: ${message}`);
  };
  if (!c || typeof c !== "object") fail("expected an object");
  if (!Number.isInteger(c.port) || !number(c.port, 1024, 65535))
    fail("port must be 1024–65535");
  for (const id of ["magenta", "drei", "a1"] as const) {
    const p = c.providers?.[id];
    if (
      !p ||
      typeof p.label !== "string" ||
      p.label.length > 80 ||
      !p.label.trim()
    )
      fail(`provider ${id}`);
    for (const v of [p.downloadMbps, p.uploadMbps])
      if (v !== null && !number(v, 0.01, 100000)) fail(`tariff for ${id}`);
    if (
      !Array.isArray(p.expectedSsids) ||
      p.expectedSsids.some((s) => typeof s !== "string" || s.length > 128)
    )
      fail(`SSIDs for ${id}`);
  }
  if (
    !c.speedtest ||
    (c.speedtest.serverId !== null &&
      (!Number.isSafeInteger(c.speedtest.serverId) || c.speedtest.serverId < 1))
  )
    fail("Speedtest server ID must be a positive integer or null");
  if (!number(c.speedtest.timeoutSeconds, 10, 600))
    fail("Speedtest timeout must be 10–600 seconds");
  if (
    !c.ping ||
    !number(c.ping.idleDurationSeconds, 1, 3600) ||
    !number(c.ping.intervalSeconds, 1, 60) ||
    !number(c.ping.responseTimeoutMs, 100, 10000)
  )
    fail("ping duration, interval (minimum 1 second), or response timeout");
  if (
    !Array.isArray(c.ping.targets) ||
    c.ping.targets.length !== 2 ||
    !["cloudflare", "google"].every((id) =>
      c.ping.targets.some((t) => t.id === id && isIP(t.host) === 4),
    )
  )
    fail("exactly one Cloudflare and Google IPv4 target required");
  if (
    !c.networkQuality ||
    !number(c.networkQuality.timeoutSeconds, 10, 600) ||
    !number(c.cooldownSeconds, 0, 300)
  )
    fail("networkQuality timeout or cooldown");
  if (c.locale !== "de-AT" || c.timezone !== "Europe/Vienna")
    fail("locale/timezone must be de-AT / Europe/Vienna");
  if (
    c.measurementsDirectory !== undefined &&
    (typeof c.measurementsDirectory !== "string" ||
      !c.measurementsDirectory.trim() ||
      c.measurementsDirectory.includes("\0"))
  )
    fail("measurementsDirectory must be a non-empty local path");
  return c;
}
export async function loadBaseConfig(): Promise<Config> {
  return validateConfig(JSON.parse(await readFile(configPath, "utf8")));
}
export async function loadConfig(): Promise<Config> {
  const config = await loadBaseConfig();
  const localPath = fileURLToPath(
    new URL("../../config.local.json", import.meta.url),
  );
  const local = await readFile(localPath, "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "{}";
      throw error;
    },
  );
  const overrides = JSON.parse(local)?.providers;
  if (overrides) {
    for (const id of ["a1", "magenta", "drei"] as const)
      config.providers[id] = { ...config.providers[id], ...overrides[id] };
  }
  return validateConfig(config);
}
export async function saveServerId(id: unknown): Promise<Config> {
  const c = await loadBaseConfig();
  c.speedtest.serverId = id as number;
  validateConfig(c);
  await writeFile(`${configPath}.tmp`, JSON.stringify(c, null, 2) + "\n", {
    mode: 0o600,
  });
  await rename(`${configPath}.tmp`, configPath);
  return loadConfig();
}
export function validateInput(value: unknown): MeasurementInput {
  const v = value as MeasurementInput;
  if (!v || !["magenta", "drei", "a1"].includes(v.provider))
    throw new Error("Select Magenta, Drei or A1.");
  for (const n of [v.downloadMbps, v.uploadMbps])
    if (
      n !== null &&
      (typeof n !== "number" || !Number.isFinite(n) || n <= 0 || n > 100000)
    )
      throw new Error("Tariff must be a positive Mbps value or null.");
  if (
    v.confirmSsidMismatch !== undefined &&
    typeof v.confirmSsidMismatch !== "boolean"
  )
    throw new Error("Invalid SSID confirmation.");
  return {
    provider: v.provider,
    downloadMbps: v.downloadMbps,
    uploadMbps: v.uploadMbps,
    confirmSsidMismatch: v.confirmSsidMismatch,
  };
}
