import { spawn } from "node:child_process";
import { loadConfig } from "./config.js";
import { createApp } from "./server/app.js";
try {
  const config = await loadConfig();
  const { app, shutdown: stopWork } = createApp(config);
  const server = app.listen(config.port, "127.0.0.1", () => {
    const url = `http://localhost:${config.port}`;
    console.log(
      `Internet Quality Monitor: ${url}\nCompleted measurements are saved locally. Press Ctrl+C to stop.`,
    );
    if (process.env.NO_OPEN !== "1" && process.platform === "darwin") {
      const browser = spawn("/usr/bin/open", [url], { stdio: "ignore" });
      browser.on("error", (e) =>
        console.error(`Open ${url} manually: ${e.message}`),
      );
    }
  });
  server.on("error", (e) => {
    console.error(`Cannot start local server: ${e.message}`);
    process.exitCode = 1;
  });
  const shutdown = async () => {
    server.close();
    server.closeAllConnections();
    await stopWork();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
}
