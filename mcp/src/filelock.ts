import { mkdir, rename, rmdir, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { CommandError, sleep } from "./exec.js";

/**
 * Cross-process lock for the shared state files in ~/.cache/axbridge: every agent session runs
 * its own server, and they all read and write the same files. A directory is created atomically.
 */
export async function withFileLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      await mkdir(lockPath);
      break;
    } catch {
      // A holder that crashed leaves the directory behind.
      const age = await stat(lockPath).then((s) => Date.now() - s.mtimeMs, () => 0);
      if (age > 10_000) await rmdir(lockPath).catch(() => undefined);
      if (Date.now() > deadline) throw new CommandError(`Could not lock ${lockPath}; another axbridge seems stuck.`);
      await sleep(25);
    }
  }
  try {
    return await fn();
  } finally {
    await rmdir(lockPath).catch(() => undefined);
  }
}

/** Readers never see a half-written file. */
export async function writeAtomic(path: string, data: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  await writeFile(tmp, data, { mode: 0o600 });
  await rename(tmp, path);
}
