import { safeResult } from "./history/store.js";
import { parseArgs } from "node:util";
import { loadConfig, validateConfig, validateInput } from "./config.js";
import { MeasurementRunner } from "./measurement/runner.js";
import { ProcessManager } from "./measurement/process.js";
import { checkTools, listServers } from "./measurement/tools.js";
import { detectNetwork } from "./measurement/network-info.js";
import { tsvHeaders, tsvRow } from "./export/tsv.js";
import { copyClipboard } from "./export/clipboard.js";
async function clipboard(value: string) {
  try {
    await copyClipboard(value);
    console.error("Copied to the macOS clipboard.");
  } catch (e) {
    console.error(String(e));
    process.exitCode = 1;
  }
}
try {
  const command = process.argv[2];
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      provider: { type: "string" },
      tariff: { type: "string" },
      headers: { type: "boolean" },
      "server-id": { type: "string" },
      "idle-seconds": { type: "string" },
      "interval-seconds": { type: "string" },
      "cooldown-seconds": { type: "string" },
      "timeout-seconds": { type: "string" },
      "confirm-ssid-mismatch": { type: "boolean" },
      json: { type: "boolean" },
      "no-copy": { type: "boolean" },
    },
  });
  if (values.headers) {
    const headers = tsvHeaders();
    console.log(headers);
    if (!values["no-copy"]) await clipboard(headers);
  } else {
    const c = await loadConfig();
    const manager = new ProcessManager();
    const stop = () => {
      manager.stopAll();
      process.exitCode = 130;
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    if (command === "servers") console.log(await listServers(manager));
    else if (command === "doctor") {
      const [tools, network] = await Promise.all([
        checkTools(manager),
        detectNetwork(manager),
      ]);
      console.log(JSON.stringify({ tools, network }, null, 2));
      if (!tools.ready) process.exitCode = 1;
    } else if (command === "measure") {
      if (values["server-id"])
        c.speedtest.serverId = Number(values["server-id"]);
      if (values["idle-seconds"])
        c.ping.idleDurationSeconds = Number(values["idle-seconds"]);
      if (values["interval-seconds"])
        c.ping.intervalSeconds = Number(values["interval-seconds"]);
      if (values["cooldown-seconds"])
        c.cooldownSeconds = Number(values["cooldown-seconds"]);
      if (values["timeout-seconds"]) {
        c.speedtest.timeoutSeconds = Number(values["timeout-seconds"]);
        c.networkQuality.timeoutSeconds = Number(values["timeout-seconds"]);
      }
      validateConfig(c);
      const provider = values.provider ?? "magenta";
      const defaults = c.providers[provider as keyof typeof c.providers];
      let download = defaults?.downloadMbps ?? null,
        upload = defaults?.uploadMbps ?? null;
      if (values.tariff) {
        if (!/^\d+(?:\.\d+)?\/\d+(?:\.\d+)?$/.test(values.tariff))
          throw new Error("Use --tariff download/upload, for example 100/20");
        [download, upload] = values.tariff.split("/").map(Number) as [
          number,
          number,
        ];
      }
      const input = validateInput({
        provider,
        downloadMbps: download,
        uploadMbps: upload,
        confirmSsidMismatch: values["confirm-ssid-mismatch"],
      });
      console.error(
        "Reminder: other devices, downloads and Wi-Fi conditions affect results. Selected provider/tariff are labels; verify your connection.",
      );
      const runner = new MeasurementRunner(manager);
      let previous = "";
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
      process.once("SIGINT", () => runner.cancel());
      process.once("SIGTERM", () => runner.cancel());
      await new Promise<void>((resolve, reject) => {
        const unsubscribe = runner.subscribe(({ result }) => {
          const phase = result.phases.find(
            (p) => p.status === "running",
          )?.label;
          if (phase && phase !== previous) {
            console.error(phase);
            previous = phase;
          }
          if (result.metadata.endedAt) {
            unsubscribe();
            resolve();
          }
        });
        try {
          runner.start(input, c);
        } catch (e) {
          unsubscribe();
          reject(e);
        }
      });
      const r = runner.result!;
      if (values.json) console.log(JSON.stringify(safeResult(r), null, 2));
      if (r.validity.valid) {
        const row = tsvRow(r);
        if (!values.json) console.log(row);
        if (!values["no-copy"]) await clipboard(row);
      } else {
        if (!values.json) console.log(JSON.stringify(safeResult(r), null, 2));
        console.error(
          `Measurement ${r.validity.status}: ${r.errors.join("; ")}`,
        );
        process.exitCode = r.validity.status === "cancelled" ? 130 : 1;
      }
    } else throw new Error("Use measure, servers, or doctor.");
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
}
