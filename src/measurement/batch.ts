import type {
  Config,
  MeasurementInput,
  NetworkInfo,
  Provider,
} from "../types.js";
import { acquireMeasurementLock } from "./lock.js";
import { detectNetwork, usableSsid } from "./network-info.js";
import { ProcessManager, abortableDelay } from "./process.js";
import type { MeasurementRunner } from "./runner.js";
import { checkTools } from "./tools.js";

const order: Provider[] = ["a1", "magenta", "drei"];

export function batchPlan(config: Config) {
  const plan = order.map((provider) => {
    const { expectedSsids, label, downloadMbps, uploadMbps } =
      config.providers[provider];
    const ssid = expectedSsids[0];
    if (
      expectedSsids.length !== 1 ||
      !ssid ||
      !usableSsid(ssid) ||
      Buffer.byteLength(ssid) > 32 ||
      /[\x00-\x1f\x7f]/.test(ssid) ||
      ssid.startsWith("-") ||
      downloadMbps === null ||
      uploadMbps === null
    )
      throw new Error(
        "Configure exactly one Wi-Fi name and both tariff speeds for each provider.",
      );
    return { provider, label, downloadMbps, uploadMbps, ssid };
  });
  if (new Set(plan.map((step) => step.ssid)).size !== plan.length)
    throw new Error("Each provider needs a distinct Wi-Fi name.");
  return plan;
}

type Step = MeasurementInput & { label: string; ssid: string };
type Stage =
  | "starting"
  | "connecting"
  | "waiting"
  | "measuring"
  | "restoring"
  | "completed"
  | "cancelled"
  | "failed";
export interface BatchStatus {
  stage: Stage;
  active: boolean;
  step: number;
  total: number;
  target: Step | null;
  message: string;
}

export class MeasurementBatch {
  status: BatchStatus | null = null;
  private controller: AbortController | null = null;
  private task: Promise<void> | null = null;
  constructor(
    private runner: MeasurementRunner,
    private publish: (status: BatchStatus) => void,
    private manager = new ProcessManager(),
    private detect = detectNetwork,
    private lock = acquireMeasurementLock,
    private tools = checkTools,
  ) {}

  get active() {
    return this.controller !== null;
  }

  start(config: Config) {
    if (this.active || this.runner.running)
      throw new Error("A measurement is already running.");
    if (!config.speedtest.serverId)
      throw new Error("Select an Ookla server before starting Test all.");
    const plan = batchPlan(config);
    this.controller = new AbortController();
    this.status = {
      stage: "starting",
      active: true,
      step: 0,
      total: plan.length,
      target: null,
      message: "Checking the current Wi-Fi connection.",
    };
    this.publish(this.status);
    this.task = this.run(structuredClone(config), plan, this.controller.signal);
    return this.status;
  }

  cancel() {
    this.controller?.abort();
    if (this.status?.stage === "measuring") this.runner.cancel();
  }

  async shutdown() {
    this.cancel();
    await this.task;
  }

  private update(patch: Partial<BatchStatus>) {
    this.status = { ...this.status!, ...patch };
    this.publish(this.status);
  }

  private matches(network: NetworkInfo, iface: string, ssid: string) {
    return (
      network.connectionType === "Wi-Fi" &&
      network.interface === iface &&
      network.ssid === ssid &&
      !!network.gateway
    );
  }

  private async waitForWifi(
    iface: string,
    ssid: string,
    signal: AbortSignal,
    seconds: number,
  ) {
    const deadline = performance.now() + seconds * 1000;
    do {
      signal.throwIfAborted();
      if (
        this.matches(
          await this.detect(this.manager, signal, false),
          iface,
          ssid,
        )
      )
        return true;
      if (performance.now() >= deadline) break;
      await abortableDelay(750, signal);
    } while (true);
    return false;
  }

  private async tryJoin(iface: string, ssid: string, signal: AbortSignal) {
    try {
      // Only configured targets are passed here. macOS handles saved credentials.
      await this.manager.run(
        "/usr/sbin/networksetup",
        ["-setairportnetwork", iface, ssid],
        {
          signal,
          timeoutMs: 12000,
        },
      );
    } catch (error) {
      if (signal.aborted) throw error;
      // Some macOS versions report failure on stdout with exit code zero.
      // The routed SSID check is authoritative for both exit-code cases.
    }
    return this.waitForWifi(iface, ssid, signal, 5);
  }

  private async connect(iface: string, target: Step, signal: AbortSignal) {
    if (await this.waitForWifi(iface, target.ssid, signal, 0)) return;
    if (await this.tryJoin(iface, target.ssid, signal)) return;
    this.update({
      stage: "waiting",
      message: `Switch to ${target.ssid} in the macOS Wi-Fi menu. Test all will continue when the connection is verified (up to 3 minutes).`,
    });
    if (!(await this.waitForWifi(iface, target.ssid, signal, 180)))
      throw new Error(
        `Wi-Fi ${target.ssid} was not verified. The remaining measurements were skipped.`,
      );
  }

  private async run(config: Config, plan: Step[], signal: AbortSignal) {
    let release: (() => Promise<void>) | undefined;
    let original: NetworkInfo | undefined;
    let stage: Stage = "completed";
    let message = "All three measurements were completed.";
    let switched = false;
    try {
      release = await this.lock();
      original = await this.detect(this.manager, signal, false);
      if (
        original.connectionType !== "Wi-Fi" ||
        !original.interface ||
        !original.ssid ||
        !original.gateway
      )
        throw new Error(
          "Connect to Wi-Fi and enable SSID detection before running Test all.",
        );
      const tools = await this.tools(this.manager, signal);
      if (!tools.ready) throw new Error(tools.issues.join(" "));
      for (const [index, target] of plan.entries()) {
        signal.throwIfAborted();
        this.update({
          stage: "connecting",
          step: index + 1,
          target,
          message: `Connecting to ${target.ssid}.`,
        });
        if (target.ssid !== original.ssid) switched = true;
        await this.connect(original.interface, target, signal);
        signal.throwIfAborted();
        this.update({
          stage: "measuring",
          message: `Measuring ${target.label} ${target.downloadMbps}/${target.uploadMbps} Mbps.`,
        });
        this.runner.start(target, config, { expectedSsid: target.ssid });
        await this.runner.waitForCompletion();
        signal.throwIfAborted();
        const result = this.runner.result!;
        if (result.validity.status !== "successful")
          throw new Error(
            `${target.label} measurement ${result.validity.status}: ${result.errors[0] ?? "see measurement details"}`,
          );
        if (
          result.warnings.some((warning) =>
            warning.startsWith("Measurement could not be saved:"),
          )
        )
          throw new Error(
            `${target.label} measurement could not be saved. Test all stopped.`,
          );
      }
    } catch (error) {
      stage = signal.aborted ? "cancelled" : "failed";
      message = signal.aborted
        ? "Test all cancelled."
        : error instanceof Error
          ? error.message
          : String(error);
    } finally {
      if (switched && original?.interface && original.ssid) {
        this.update({
          stage: "restoring",
          message: `Restoring ${original.ssid}.`,
        });
        const restoreSignal = new AbortController().signal;
        try {
          if (
            (await this.waitForWifi(
              original.interface,
              original.ssid,
              restoreSignal,
              0,
            )) ||
            (await this.tryJoin(
              original.interface,
              original.ssid,
              restoreSignal,
            ))
          ) {
            message += ` Reconnected to ${original.ssid}.`;
          } else
            message += ` Reconnect to ${original.ssid} using the macOS Wi-Fi menu.`;
        } catch {
          message += ` Reconnect to ${original.ssid} using the macOS Wi-Fi menu.`;
        }
      }
      await release?.();
      this.controller = null;
      this.update({ stage, active: false, message });
    }
  }
}
