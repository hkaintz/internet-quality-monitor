// The server owns the write end of stdin. EOF also stops ping if the server is
// killed without running its shutdown hook. Both processes share a process group.
import { spawn } from "node:child_process";
const [command, ...args] = process.argv.slice(2);
if (command !== "/sbin/ping") process.exit(2);
const child = spawn(command, args, { stdio: ["ignore", "inherit", "inherit"] });
let cleanup: NodeJS.Timeout | undefined;
const stop = () => {
  child.kill("SIGINT");
  cleanup ??= setTimeout(() => child.kill("SIGKILL"), 700);
};
process.stdin.on("end", stop);
process.stdin.resume();
// Group signals reach ping directly. Keep the watchdog alive until it exits.
process.on("SIGINT", () => {});
process.on("SIGTERM", () => {});
child.on("error", (error) => {
  console.error(error.message);
  process.exit(1);
});
child.on("close", (code, signal) => {
  clearTimeout(cleanup);
  process.exit(code ?? (signal === "SIGINT" ? 130 : 1));
});
