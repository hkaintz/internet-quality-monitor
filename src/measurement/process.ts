import { fileURLToPath } from "node:url";
import { spawn, type ChildProcess } from "node:child_process";
export interface CommandOptions {
  signal?: AbortSignal;
  timeoutMs?: number | null;
  streamOutput?: boolean;
  onStdout?: (data: string) => void;
  onLine?: (line: string) => void;
  onExit?: () => void;
  onStderr?: (data: string) => void;
  supervise?: boolean;
  env?: NodeJS.ProcessEnv;
  acceptCodes?: number[];
  gracefulStop?: AbortSignal;
}
export interface CommandOutput {
  stdout: string;
  stderr: string;
  code: number;
  durationSeconds: number;
}
export class CommandError extends Error {
  constructor(
    message: string,
    public output: CommandOutput,
  ) {
    super(message);
  }
}
export class ProcessManager {
  private children = new Set<ChildProcess>();
  get activeCount() {
    return this.children.size;
  }
  private kill(child: ChildProcess, signal: NodeJS.Signals) {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        /* already exited */
      }
    }
  }
  stopAll() {
    for (const child of this.children) {
      this.kill(child, "SIGTERM");
      const timer = setTimeout(() => this.kill(child, "SIGKILL"), 800);
      timer.unref();
    }
  }
  run(
    command: string,
    args: string[],
    options: CommandOptions = {},
  ): Promise<CommandOutput> {
    return new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new Error("Measurement cancelled"));
        return;
      }
      const start = Date.now();
      let stdout = "",
        stderr = "",
        pending = "",
        failure: string | null = null;
      let escalation: NodeJS.Timeout | undefined;
      const child = spawn(
        options.supervise ? process.execPath : command,
        options.supervise
          ? [
              fileURLToPath(new URL("./probe-watchdog.js", import.meta.url)),
              command,
              ...args,
            ]
          : args,
        {
          stdio: [options.supervise ? "pipe" : "ignore", "pipe", "pipe"],
          detached: true,
          env: { ...process.env, LC_ALL: "C", LANG: "C", ...options.env },
        },
      );
      this.children.add(child);
      const stop = (reason: string | null, signal: NodeJS.Signals) => {
        failure ??= reason;
        this.kill(child, signal);
        escalation ??= setTimeout(() => this.kill(child, "SIGKILL"), 800);
      };
      const abort = () => stop("Measurement cancelled", "SIGTERM");
      const graceful = () => stop(null, "SIGINT");
      options.signal?.addEventListener("abort", abort, { once: true });
      options.gracefulStop?.addEventListener("abort", graceful, { once: true });
      const timeout =
        options.timeoutMs === null
          ? undefined
          : setTimeout(
              () => stop(`Command timed out: ${command}`, "SIGTERM"),
              options.timeoutMs ?? 10000,
            );
      const cleanup = () => {
        clearTimeout(timeout);
        clearTimeout(escalation);
        this.children.delete(child);
        options.signal?.removeEventListener("abort", abort);
        options.gracefulStop?.removeEventListener("abort", graceful);
      };
      child.stdout!.on("data", (data: Buffer) => {
        const chunk = data.toString();
        if (!options.streamOutput) stdout += chunk;
        options.onStdout?.(chunk);
        pending += chunk;
        if (stdout.length > 8_000_000 || pending.length > 8_000_000) {
          stop("Command output exceeded safety limit", "SIGTERM");
          return;
        }
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? "";
        for (const line of lines) {
          try {
            options.onLine?.(line);
          } catch (e) {
            stop(
              e instanceof Error ? e.message : "Output parser failed",
              "SIGTERM",
            );
          }
        }
      });
      child.stderr!.on("data", (data: Buffer) => {
        const chunk = data.toString();
        if (!options.streamOutput) stderr = (stderr + chunk).slice(-100000);
        options.onStderr?.(chunk);
      });
      child.on("error", (e) => {
        failure = `Cannot run ${command}: ${e.message}`;
      });
      child.once("exit", () => options.onExit?.());
      child.on("close", (code, signal) => {
        if (pending && !failure) {
          try {
            options.onLine?.(pending);
          } catch (error) {
            failure =
              error instanceof Error ? error.message : "Output parser failed";
          }
        }
        cleanup();
        const output = {
          stdout,
          stderr,
          code: code ?? -1,
          durationSeconds: (Date.now() - start) / 1000,
        };
        if (failure) reject(new CommandError(failure, output));
        else if (
          !(options.acceptCodes ?? [0]).includes(code ?? -1) &&
          !(
            options.gracefulStop?.aborted &&
            (signal === "SIGINT" || (options.supervise && code === 130))
          )
        )
          reject(
            new CommandError(
              `${command} failed (${code ?? signal}): ${stderr.trim() || stdout.trim() || "no diagnostic output"}`,
              output,
            ),
          );
        else resolve(output);
      });
    });
  }
}
export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new Error("Measurement cancelled"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}
