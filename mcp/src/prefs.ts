import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import type { BuildStamp } from "./leases.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, simctl, CommandError } from "./exec.js";

export type DefaultValue = string | number | boolean;

export async function dataContainer(udid: string, bundleId: string): Promise<string> {
  try {
    return await simctl(["get_app_container", udid, bundleId, "data"]);
  } catch {
    throw new CommandError(`${bundleId} is not installed on this simulator.`);
  }
}

export async function appBundle(udid: string, bundleId: string): Promise<string | undefined> {
  return simctl(["get_app_container", udid, bundleId, "app"]).catch(() => undefined);
}

/**
 * The plist inside the app's sandbox, without ".plist": `defaults` takes an absolute path as the
 * domain. A bare bundle id would land in the simulator's own Library/Preferences, which the
 * sandboxed app never reads.
 */
export function prefsDomain(container: string, bundleId: string): string {
  return join(container, "Library", "Preferences", bundleId);
}

export function defaultsArgs(value: DefaultValue): [string, string] {
  if (typeof value === "boolean") return ["-bool", String(value)];
  if (typeof value === "number") return [Number.isInteger(value) ? "-int" : "-float", String(value)];
  return ["-string", value];
}

/** Written through the simulator's cfprefsd so its cache and the file agree. */
export async function writeDefaults(udid: string, bundleId: string, values: Record<string, DefaultValue>): Promise<void> {
  const entries = Object.entries(values);
  if (entries.length === 0) return;
  const domain = prefsDomain(await dataContainer(udid, bundleId), bundleId);
  for (const [key, value] of entries) {
    await simctl(["spawn", udid, "defaults", "write", domain, key, ...defaultsArgs(value)]);
  }
}

/**
 * Deleting the files alone is not enough: cfprefsd keeps the old values cached and writes them
 * back the next time the app touches its defaults.
 */
async function clearPrefs(udid: string, container: string): Promise<void> {
  const prefsDir = join(container, "Library", "Preferences");
  const plists = await readdir(prefsDir).catch(() => [] as string[]);
  for (const file of plists.filter((f) => f.endsWith(".plist"))) {
    await simctl(["spawn", udid, "defaults", "delete", join(prefsDir, file.replace(/\.plist$/, ""))]).catch(() => undefined);
    await rm(join(prefsDir, file), { force: true });
  }
}

export async function wipeAppData(udid: string, bundleId: string): Promise<void> {
  const container = await dataContainer(udid, bundleId);
  await clearPrefs(udid, container);
  await run("/bin/rm", ["-rf", join(container, "Library"), join(container, "Documents"), join(container, "tmp")]);
}

export type CopyScope = "prefs" | "data";

/**
 * Copies an app's state between simulators. "prefs" replaces only the UserDefaults; "data"
 * replaces Documents and Library (without Caches) as well.
 */
export async function copyAppState(fromUdid: string, toUdid: string, bundleId: string, scope: CopyScope): Promise<string[]> {
  const source = await dataContainer(fromUdid, bundleId);
  const target = await dataContainer(toUdid, bundleId);
  await simctl(["terminate", toUdid, bundleId]).catch(() => undefined);
  // prefs leaves the target's documents and databases alone and replaces only its UserDefaults.
  if (scope === "data") await wipeAppData(toUdid, bundleId);
  else await clearPrefs(toUdid, target);
  const copied: string[] = [];
  const skip = [join(source, "Library", "Caches"), join(source, "Library", "Preferences")];
  if (scope === "data") {
    for (const item of ["Library", "Documents"]) {
      const from = join(source, item);
      if (!(await readdir(from).catch(() => undefined))) continue;
      await mkdir(join(target, item), { recursive: true });
      await cp(from, join(target, item), { recursive: true, filter: (src) => !skip.some((s) => src.startsWith(s)) });
      copied.push(item);
    }
  }
  // Exported and imported through each simulator's cfprefsd: the file on disk can lag behind the
  // source's cache, and a copied file would be shadowed by the target's.
  const prefsDir = join(source, "Library", "Preferences");
  const plists = (await readdir(prefsDir).catch(() => [] as string[])).filter((f) => f.endsWith(".plist"));
  const tmp = await mkdtemp(join(tmpdir(), "axbridge-prefs-"));
  try {
    for (const file of plists) {
      const name = file.replace(/\.plist$/, "");
      const exported = join(tmp, file);
      await simctl(["spawn", fromUdid, "defaults", "export", join(prefsDir, name), exported]);
      await simctl(["spawn", toUdid, "defaults", "import", join(target, "Library", "Preferences", name), exported]);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
  if (plists.length) copied.push(`Library/Preferences (${plists.length} plist${plists.length === 1 ? "" : "s"})`);
  return copied;
}

/**
 * Identifies the installed build by content. Debug builds keep the app's code in
 * <App>.debug.dylib next to a small stub executable, so both are hashed.
 */
export async function installedBuild(udid: string, bundleId: string): Promise<BuildStamp | undefined> {
  const app = await appBundle(udid, bundleId);
  if (!app) return undefined;
  try {
    const exe = await run("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleExecutable", join(app, "Info.plist")]);
    const hash = createHash("sha1");
    let size = 0;
    let mtimeMs = 0;
    for (const file of [exe, `${exe}.debug.dylib`]) {
      const path = join(app, file);
      const info = await stat(path).catch(() => undefined);
      if (!info) continue;
      hash.update(await readFile(path));
      size += info.size;
      mtimeMs = Math.max(mtimeMs, Math.round(info.mtimeMs));
    }
    return size ? { mtimeMs, size, hash: hash.digest("hex").slice(0, 16) } : undefined;
  } catch {
    return undefined;
  }
}
