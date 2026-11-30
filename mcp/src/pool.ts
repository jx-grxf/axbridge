import { spawn } from "node:child_process";
import { simctl, CommandError } from "./exec.js";
import { listDevices, ensureBooted, pickDevice, type Device } from "./devices.js";
import { acquire, createLeased, LeaseError, OWNER, readLeases, type Lease } from "./leases.js";

export const POOL_PREFIX = "axbridge-";

const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const typeTail = (identifier = "") => identifier.replace("com.apple.CoreSimulator.SimDeviceType.", "");

export function isPoolDevice(d: Pick<Device, "name">): boolean {
  return d.name.startsWith(POOL_PREFIX);
}

/** "iPhone-17-Pro" for "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro". */
export function typeMatches(d: Device, query: string): boolean {
  return normalize(typeTail(d.type)) === normalize(query);
}

/**
 * Pure ranking so it can be tested. Own leases first, then booted and shut-down pool devices.
 * Other simulators are only taken when named: they may be in use by a session or a person that
 * holds no lease (an older axbridge, Xcode, a human).
 */
export function rankCandidates(
  devices: Device[],
  leases: Lease[],
  opts: { owner: string; type?: string; exclude?: string[] },
): Device[] {
  const heldBy = new Map(leases.map((l) => [l.udid, l.owner]));
  const rank = (d: Device): number => {
    const holder = heldBy.get(d.udid);
    if (holder === opts.owner) return 0;
    if (holder) return -1;
    if (!isPoolDevice(d)) return -1;
    return d.state === "Booted" ? 1 : 2;
  };
  return devices
    .filter((d) => d.available && d.runtime.startsWith("iOS") && !opts.exclude?.includes(d.udid))
    .filter((d) => !opts.type || typeMatches(d, opts.type))
    .map((d) => ({ d, r: rank(d) }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r || a.d.name.localeCompare(b.d.name, undefined, { numeric: true }))
    .map((x) => x.d);
}

export function nextPoolName(existing: string[], typeName: string): string {
  const stem = `${POOL_PREFIX}${typeName.replace(/[^A-Za-z0-9]+/g, "-").replace(/-+$/, "")}-`;
  let n = 1;
  while (existing.includes(`${stem}${n}`)) n++;
  return `${stem}${n}`;
}

interface DeviceType {
  name: string;
  identifier: string;
  productFamily?: string;
}

async function resolveType(query: string): Promise<DeviceType> {
  const raw = JSON.parse(await simctl(["list", "devicetypes", "--json"])) as { devicetypes: DeviceType[] };
  const phones = raw.devicetypes.filter((t) => t.productFamily === "iPhone" || t.productFamily === "iPad");
  const q = normalize(query);
  const hit = phones.find((t) => normalize(t.name) === q || normalize(typeTail(t.identifier)) === q)
    ?? phones.find((t) => normalize(t.name).includes(q));
  if (!hit) throw new CommandError(`No device type "${query}". Examples: ${phones.slice(0, 6).map((t) => t.name).join(", ")}`);
  return hit;
}

async function newestIosRuntime(): Promise<string> {
  const raw = JSON.parse(await simctl(["list", "runtimes", "--json"])) as {
    runtimes: Array<{ identifier: string; name: string; isAvailable: boolean }>;
  };
  const ios = raw.runtimes.filter((r) => r.isAvailable && r.name.startsWith("iOS"));
  if (ios.length === 0) throw new CommandError("No iOS simulator runtime is installed.");
  return ios[ios.length - 1].identifier;
}

export interface Claimed {
  device: Device;
  how: "held" | "reused" | "booted" | "created" | "taken over";
}

export async function claim(opts: { device?: string; type?: string; from?: Device; force?: boolean }): Promise<Claimed> {
  const devices = await listDevices();
  if (opts.device) {
    const d = pickDevice(devices, opts.device);
    const before = (await readLeases()).find((l) => l.udid === d.udid);
    await acquire(d.udid, d.name, { force: opts.force });
    await ensureBooted(d);
    const how = before?.owner === OWNER ? "held" : before ? "taken over" : d.state === "Booted" ? "reused" : "booted";
    return { device: { ...d, state: "Booted" }, how };
  }

  let typeQuery = opts.type;
  if (!typeQuery && opts.from?.type) typeQuery = typeTail(opts.from.type);
  const type = typeQuery ? await resolveType(typeQuery) : undefined;
  const candidates = rankCandidates(devices, await readLeases(), {
    owner: OWNER,
    type: type ? typeTail(type.identifier) : undefined,
    exclude: opts.from ? [opts.from.udid] : [],
  });
  for (const d of candidates) {
    try {
      const lease = await acquire(d.udid, d.name);
      const how = lease.since < Date.now() - 1_000 ? "held" : d.state === "Booted" ? "reused" : "booted";
      await ensureBooted(d);
      return { device: { ...d, state: "Booted" }, how };
    } catch (error) {
      if (!(error instanceof LeaseError)) throw error;
    }
  }

  const chosen = type ?? (await resolveType("iPhone 17"));
  const runtime = await newestIosRuntime();
  const { udid, name } = await createLeased(async () => {
    const name = nextPoolName((await listDevices()).map((d) => d.name), chosen.name);
    return { udid: (await simctl(["create", name, chosen.identifier, runtime])).trim(), name };
  });
  const created: Device = { udid, name, state: "Shutdown", runtime: "iOS", available: true, type: chosen.identifier };
  await ensureBooted(created);
  return { device: { ...created, state: "Booted" }, how: "created" };
}

/** Pool devices are shut down when their session lets go, so idle clones do not hold memory. */
export function shutdownPoolDevice(d: Pick<Device, "udid" | "name">, wait = false): Promise<void> | void {
  if (!isPoolDevice(d)) return wait ? Promise.resolve() : undefined;
  if (wait) return simctl(["shutdown", d.udid]).then(() => undefined, () => undefined);
  // Detached so it finishes even when this runs from the exit handler.
  const child = spawn("xcrun", ["simctl", "shutdown", d.udid], { detached: true, stdio: "ignore" });
  child.on("error", () => undefined);
  child.unref();
}
