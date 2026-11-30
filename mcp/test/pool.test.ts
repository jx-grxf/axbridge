import { describe, expect, it } from "vitest";
import type { Device } from "../src/devices.js";
import { isExpired, IDLE_MS, prune, type Lease } from "../src/leases.js";
import { nextPoolName, rankCandidates } from "../src/pool.js";
import { defaultsArgs, prefsDomain } from "../src/prefs.js";

const dev = (name: string, state = "Booted", type = "com.apple.CoreSimulator.SimDeviceType.iPhone-17"): Device => ({
  name, state, type, runtime: "iOS 27.2", available: true, udid: `UDID-${name}`,
});

const lease = (udid: string, owner: string, extra: Partial<Lease> = {}): Lease => ({
  udid, name: udid, owner, pid: 1, label: "repo", cwd: "/repo", since: 0, lastActive: Date.now(), ...extra,
});

describe("leases", () => {
  it("expire when the process is gone", () => {
    expect(isExpired(lease("a", "x"), Date.now(), () => false)).toBe(true);
    expect(isExpired(lease("a", "x"), Date.now(), () => true)).toBe(false);
  });

  it("expire after the idle time", () => {
    const now = Date.now();
    expect(isExpired(lease("a", "x", { lastActive: now - IDLE_MS - 1 }), now, () => true)).toBe(true);
    expect(prune([lease("a", "x"), lease("b", "y", { lastActive: now - IDLE_MS - 1 })], now, () => true).map((l) => l.udid)).toEqual(["a"]);
  });
});

describe("rankCandidates", () => {
  it("prefers own devices, then booted pool devices, then shut-down ones", () => {
    const devices = [dev("axbridge-iPhone-17-2", "Shutdown"), dev("axbridge-iPhone-17-1"), dev("mine")];
    const ranked = rankCandidates(devices, [lease("UDID-mine", "me")], { owner: "me" });
    expect(ranked.map((d) => d.name)).toEqual(["mine", "axbridge-iPhone-17-1", "axbridge-iPhone-17-2"]);
  });

  it("never picks other sessions' devices or simulators outside the pool", () => {
    const devices = [dev("axbridge-iPhone-17-1"), dev("OG-Agent-17"), dev("iPhone 17", "Shutdown")];
    expect(rankCandidates(devices, [lease("UDID-axbridge-iPhone-17-1", "other")], { owner: "me" })).toEqual([]);
  });

  it("filters by device type and skips the source", () => {
    const pro = dev("axbridge-iPhone-17-Pro-1", "Booted", "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro");
    const devices = [dev("axbridge-iPhone-17-1"), pro];
    expect(rankCandidates(devices, [], { owner: "me", type: "iPhone-17-Pro" })).toEqual([pro]);
    expect(rankCandidates(devices, [], { owner: "me", exclude: [pro.udid] }).map((d) => d.name)).toEqual(["axbridge-iPhone-17-1"]);
  });
});

describe("nextPoolName", () => {
  it("takes the lowest free number", () => {
    expect(nextPoolName(["axbridge-iPhone-17-1", "axbridge-iPhone-17-3"], "iPhone 17")).toBe("axbridge-iPhone-17-2");
    expect(nextPoolName([], "iPad Air 11-inch (M4)")).toBe("axbridge-iPad-Air-11-inch-M4-1");
  });
});

describe("prefs", () => {
  it("writes into the app container, not the simulator's own preferences", () => {
    expect(prefsDomain("/c/Data/Application/X", "dev.app")).toBe("/c/Data/Application/X/Library/Preferences/dev.app");
  });

  it("maps values to defaults types", () => {
    expect(defaultsArgs(true)).toEqual(["-bool", "true"]);
    expect(defaultsArgs(3)).toEqual(["-int", "3"]);
    expect(defaultsArgs(1.5)).toEqual(["-float", "1.5"]);
    expect(defaultsArgs("x")).toEqual(["-string", "x"]);
  });
});
