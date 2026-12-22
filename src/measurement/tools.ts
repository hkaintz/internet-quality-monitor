import { ProcessManager } from "./process.js";
export const ooklaSetup =
  "Install the official Ookla CLI: brew tap teamookla/speedtest && brew install teamookla/speedtest/speedtest. Then run speedtest in Terminal to review and accept its license/GDPR prompts yourself. The app never passes acceptance flags.";
export interface ToolCheck {
  ready: boolean;
  versions: Record<string, string>;
  issues: string[];
}
export async function checkTools(
  manager: ProcessManager,
  signal?: AbortSignal,
): Promise<ToolCheck> {
  const versions: Record<string, string> = {},
    issues: string[] = [];
  if (process.platform !== "darwin") issues.push("Measurements require macOS.");
  const run = async (command: string, args: string[]) =>
    (await manager.run(command, args, { signal, timeoutMs: 5000 })).stdout;
  await Promise.all([
    (async () => {
      try {
        const version = await run("speedtest", ["--version"]);
        const help = await run("speedtest", ["--help"]);
        if (
          !/Ookla/.test(version) ||
          !help.includes("--server-id") ||
          !help.includes("json")
        )
          throw new Error("Unsupported or unofficial speedtest executable");
        versions.speedtest = version.trim().split("\n")[0]!;
      } catch (e) {
        issues.push(`${e instanceof Error ? e.message : e}. ${ooklaSetup}`);
      }
    })(),
    (async () => {
      try {
        const help = await run("/usr/bin/networkQuality", ["-h"]);
        if (!help.includes("-c"))
          throw new Error("networkQuality does not support JSON");
        versions.networkQuality =
          "macOS bundled; " +
          (help.includes("-M") ? "supports -c and -M" : "supports -c");
      } catch (e) {
        issues.push(
          `networkQuality unavailable: ${e instanceof Error ? e.message : e}. Requires macOS Monterey or later.`,
        );
      }
    })(),
    (async () => {
      try {
        versions.macOS = (
          await run("/usr/bin/sw_vers", ["-productVersion"])
        ).trim();
      } catch (e) {
        issues.push(String(e));
      }
    })(),
    (async () => {
      try {
        await manager.run("/sbin/ping", [], {
          signal,
          timeoutMs: 5000,
          acceptCodes: [64],
        });
        versions.ping = "native macOS /sbin/ping";
      } catch (e) {
        issues.push(`Native ping unavailable: ${e}`);
      }
    })(),
  ]);
  return { ready: issues.length === 0, versions, issues };
}
export async function listServers(
  manager: ProcessManager,
  signal?: AbortSignal,
): Promise<string> {
  try {
    return (
      await manager.run("speedtest", ["--servers"], {
        signal,
        timeoutMs: 30000,
      })
    ).stdout;
  } catch (e) {
    throw new Error(`${e instanceof Error ? e.message : e}\n${ooklaSetup}`);
  }
}
