import { mkdir, readFile, writeFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
// Transient coordination only: no measurements are stored here.
const defaultDirectory = join(
  tmpdir(),
  `internet-quality-monitor-${process.getuid?.() ?? "local"}.lock`,
);
export async function acquireMeasurementLock(
  directory = defaultDirectory,
): Promise<() => Promise<void>> {
  const nonce = randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let stale = false;
      try {
        const owner = JSON.parse(
          await readFile(join(directory, "owner.json"), "utf8"),
        ) as { pid: number };
        if (!Number.isSafeInteger(owner.pid) || owner.pid < 1)
          throw new Error("Invalid lock owner");
        try {
          process.kill(owner.pid, 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") stale = true;
        }
      } catch {
        stale = Date.now() - (await stat(directory)).mtimeMs > 10000;
      }
      if (stale && attempt === 0) {
        await rm(directory, { recursive: true, force: true });
        continue;
      }
      throw new Error(
        "Another web or CLI measurement is already running. Wait for it to finish.",
      );
    }
    try {
      await writeFile(
        join(directory, "owner.json"),
        JSON.stringify({ pid: process.pid, nonce }),
        { mode: 0o600 },
      );
    } catch (e) {
      await rm(directory, { recursive: true, force: true });
      throw e;
    }
    return async () => {
      try {
        const owner = JSON.parse(
          await readFile(join(directory, "owner.json"), "utf8"),
        ) as { nonce: string };
        if (owner.nonce === nonce)
          await rm(directory, { recursive: true, force: true });
      } catch {
        /* already removed */
      }
    };
  }
  throw new Error("Unable to acquire measurement lock.");
}
