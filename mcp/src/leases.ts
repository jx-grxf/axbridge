import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { withFileLock, writeAtomic } from "./filelock.js";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { CommandError } from "./exec.js";

export interface BuildStamp {
  mtimeMs: number;
  size: number;
  hash?: string;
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

async function readFileLeases(): Promise<Lease[]> {
  return prune(parse(await readFile(FILE, "utf8").catch(() => "[]")), Date.now());
}

/** Runs with the lock already held; only for callers inside withFileLock(LOCK). */
async function mutate<T>(fn: (leases: Lease[]) => T): Promise<T> {
  const leases = await readFileLeases();
  const result = fn(leases);
  await writeAtomic(FILE, JSON.stringify(leases, null, 2));
  return result;
}

function update<T>(fn: (leases: Lease[]) => T): Promise<T> {
  return withFileLock(LOCK, () => mutate(fn));
}

function newLease(udid: string, name: string, now: number): Lease {
  return { udid, name, owner: OWNER, pid: process.pid, label: basename(process.cwd()), cwd: process.cwd(), since: now, lastActive: now };
}

/**
 * Creates a simulator and leases it in one step under the lock, so two sessions that both find
 * no free device cannot pick the same pool name.
 */
export async function createLeased(create: () => Promise<{ udid: string; name: string }>): Promise<Lease> {
  return withFileLock(LOCK, async () => {
    const { udid, name } = await create();
    return mutate((leases) => {
      const lease = newLease(udid, name, Date.now());
      leases.push(lease);
      return { ...lease };
    });
  });
}

/** Keeps a session's lease alive while it only reads (screen, wait_for, screenshots). */
export async function touchOwn(udid: string): Promise<void> {
  const held = (await readFileLeases()).find((l) => l.udid === udid && l.owner === OWNER);
  if (!held || Date.now() - held.lastActive < 60_000) return;
  await update((leases) => {
    const lease = leases.find((l) => l.udid === udid && l.owner === OWNER);
    if (lease) lease.lastActive = Date.now();
  });
}

export async function readLeases(): Promise<Lease[]> {
  return readFileLeases();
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
    const lease = newLease(udid, name, now);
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
  let locked = true;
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
    locked = age >= 10_000;
  }
  try {
    const leases = parse(readFileSync(FILE, "utf8"));
    const mine = leases.filter((l) => l.owner === OWNER);
    // Someone else holds the lock: leave the file to them (our leases expire with this pid),
    // but still report ours so the pool simulators get shut down.
    if (mine.length === 0 || !locked) return mine;
    const tmp = `${FILE}.${process.pid}.exit`;
    writeFileSync(tmp, JSON.stringify(leases.filter((l) => l.owner !== OWNER), null, 2), { mode: 0o600 });
    renameSync(tmp, FILE);
    return mine;
  } catch {
    return [];
  } finally {
    if (locked) {
      try {
        rmdirSync(LOCK);
      } catch {
        // already gone
      }
    }
  }
}
