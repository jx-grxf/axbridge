import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rename, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { CommandError, sleep } from "./exec.js";

export interface BuildStamp {
  mtimeMs: number;
  size: number;
}

export interface Lease {
  udid: string;
  name: string;
  owner: string;
  pid: number;
  label: string;
  cwd: string;
  since: number;
  lastActive: number;
  bundleId?: string;
  build?: BuildStamp;
}

export const IDLE_MS = 20 * 60_000;
const STATE_DIR = join(homedir(), ".cache", "axbridge");
const FILE = join(STATE_DIR, "leases.json");
const LOCK = join(STATE_DIR, "leases.lock");

/** One owner per server process; a Claude Code or Codex session runs its own server. */
export const OWNER = `${process.pid}-${randomBytes(4).toString("hex")}`;

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Pure so it can be tested: a lease ends when its process is gone or it sat idle too long. */
export function isExpired(lease: Lease, now: number, alive: (pid: number) => boolean = pidAlive): boolean {
  return now - lease.lastActive > IDLE_MS || !alive(lease.pid);
}

export function prune(leases: Lease[], now: number, alive: (pid: number) => boolean = pidAlive): Lease[] {
  return leases.filter((l) => !isExpired(l, now, alive));
}

function parse(raw: string): Lease[] {
  try {
    const data = JSON.parse(raw) as unknown;
    return Array.isArray(data) ? (data as Lease[]).filter((l) => l && typeof l.udid === "string") : [];
  } catch {
    return [];
  }
}

async function lock(): Promise<void> {
  await mkdir(STATE_DIR, { recursive: true });
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      await mkdir(LOCK);
      return;
    } catch {
      // A holder that crashed leaves the directory behind.
      const age = await stat(LOCK).then((s) => Date.now() - s.mtimeMs, () => 0);
      if (age > 10_000) await rmdir(LOCK).catch(() => undefined);
      if (Date.now() > deadline) throw new CommandError("Could not lock ~/.cache/axbridge/leases.json; another axbridge is stuck.");
      await sleep(25);
    }
  }
}

async function update<T>(fn: (leases: Lease[]) => T): Promise<T> {
  await lock();
  try {
    const leases = prune(parse(await readFile(FILE, "utf8").catch(() => "[]")), Date.now());
    const result = fn(leases);
    const tmp = `${FILE}.${process.pid}`;
    await writeFile(tmp, JSON.stringify(leases, null, 2), { mode: 0o600 });
    await rename(tmp, FILE);
    return result;
  } finally {
    await rmdir(LOCK).catch(() => undefined);
  }
}

export async function readLeases(): Promise<Lease[]> {
  return prune(parse(await readFile(FILE, "utf8").catch(() => "[]")), Date.now());
}

export function describeLease(lease: Lease, now = Date.now()): string {
  const idle = Math.round((now - lease.lastActive) / 60_000);
  const app = lease.bundleId ? `, ${lease.bundleId}` : "";
  return `session in "${lease.label}" (pid ${lease.pid}${app}, active ${idle === 0 ? "just now" : `${idle} min ago`})`;
}

export class LeaseError extends CommandError {}

/**
 * Takes or refreshes the lease on a device for this server. Another session's live lease is
 * only taken over with force.
 */
export async function acquire(udid: string, name: string, opts: { force?: boolean } = {}): Promise<Lease> {
  return update((leases) => {
    const now = Date.now();
    const index = leases.findIndex((l) => l.udid === udid);
    const held = index >= 0 ? leases[index] : undefined;
    if (held && held.owner !== OWNER && !opts.force) {
      throw new LeaseError(
        `${name} is in use by another ${describeLease(held, now)}. ` +
          `Take a free simulator with \`claim_device\`, or take this one over with \`claim_device\` device "${name}" force true.`,
      );
    }
    if (held && held.owner === OWNER) {
      held.lastActive = now;
      return { ...held };
    }
    const lease: Lease = { udid, name, owner: OWNER, pid: process.pid, label: basename(process.cwd()), cwd: process.cwd(), since: now, lastActive: now };
    if (index >= 0) leases.splice(index, 1, lease);
    else leases.push(lease);
    return { ...lease };
  });
}

export async function annotate(udid: string, patch: Partial<Pick<Lease, "bundleId" | "build">>): Promise<void> {
  await update((leases) => {
    const lease = leases.find((l) => l.udid === udid && l.owner === OWNER);
    if (lease) Object.assign(lease, patch);
  });
}

export async function release(udid: string): Promise<boolean> {
  return update((leases) => {
    const index = leases.findIndex((l) => l.udid === udid && l.owner === OWNER);
    if (index < 0) return false;
    leases.splice(index, 1);
    return true;
  });
}

/** For a person at the terminal: frees a device whatever session holds it. */
export async function forceRelease(udid: string): Promise<Lease | undefined> {
  return update((leases) => {
    const index = leases.findIndex((l) => l.udid === udid);
    return index < 0 ? undefined : leases.splice(index, 1)[0];
  });
}

/** Leases another live session holds on this device, if any. */
export async function foreignLease(udid: string): Promise<Lease | undefined> {
  return (await readLeases()).find((l) => l.udid === udid && l.owner !== OWNER);
}

export async function ownLeases(): Promise<Lease[]> {
  return (await readLeases()).filter((l) => l.owner === OWNER);
}

/** Synchronous, for the exit handler: hand back every device this server holds. */
export function releaseAllSync(): Lease[] {
  try {
    mkdirSync(LOCK);
  } catch {
    const age = (() => {
      try {
        return Date.now() - statSync(LOCK).mtimeMs;
      } catch {
        return 0;
      }
    })();
    if (age < 10_000) return [];
  }
  try {
    const leases = parse(readFileSync(FILE, "utf8"));
    const mine = leases.filter((l) => l.owner === OWNER);
    if (mine.length === 0) return [];
    const tmp = `${FILE}.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(leases.filter((l) => l.owner !== OWNER), null, 2), { mode: 0o600 });
    renameSync(tmp, FILE);
    return mine;
  } catch {
    return [];
  } finally {
    try {
      rmdirSync(LOCK);
    } catch {
      // already gone
    }
  }
}
