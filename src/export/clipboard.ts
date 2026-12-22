import { spawn } from "node:child_process";
export async function copyClipboard(value: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("/usr/bin/pbcopy", [], {
      stdio: ["pipe", "ignore", "pipe"],
    });
    let error = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Clipboard timed out. Copy the printed TSV manually."));
    }, 5000);
    child.stderr.on("data", (data) => {
      error += String(data);
    });
    child.stdin.on("error", () => {});
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      code === 0
        ? resolve()
        : reject(
            new Error(
              `Clipboard failed: ${error}. Copy the printed TSV manually.`,
            ),
          );
    });
    child.stdin.end(value);
  });
}
