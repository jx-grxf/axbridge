#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { cp, mkdtemp, writeFile, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { flushStdio, run, simctl, sleep, CommandError } from "./exec.js";
import {
  listDevices,
  resolveDevice,
  ensureBooted,
  openDeviceViewer,
  readSimulatorLogs,
  type Device,
} from "./devices.js";
import { newSession, sessionFor, listSessions, call } from "./bridge.js";
import { type BuildStamp, acquire, annotate, touchOwn, describeLease, foreignLease, ownLeases, readLeases, release, releaseAllSync, OWNER } from "./leases.js";
import { claim, isPoolDevice, shutdownPoolDevice } from "./pool.js";
import { copyAppState, appBundle, installedBuild, wipeAppData, writeDefaults } from "./prefs.js";
import { startRecording, stopRecording, stopAllRecordings } from "./record.js";
import { screenshot, compare } from "./images.js";
import { buildForSimulator, bundleIdOf } from "./build.js";
import { VERSION, newerVersion, updateHint } from "./version.js";
import {
  classifyError,
  countScreenElements,
  formatAnalyticsReport,
  readAnalyticsEvents,
  recordEvent,
  resetAnalytics,
  summarizeAnalytics,
} from "./analytics.js";

if (process.argv.length > 2) {
  const { runCli } = await import("./cli.js");
  const code = await runCli(process.argv.slice(2));
  await flushStdio();
  process.exit(code);
}

// Start from the cached answer so the handshake never waits for the network; the refresh
// below updates `latest` for the tool results of this session and the next start.
let latest = await newerVersion(0, { cacheOnly: true });
void newerVersion().then((fresh) => {
  latest = fresh ?? latest;
});
const SESSION_ID = randomBytes(8).toString("hex");

const INSTRUCTIONS = `axbridge drives iOS Simulator apps as text.
Workflow: \`launch\` (or \`build_and_run\`) starts the app with the bridge and returns the screen as text.
Then use \`tap\`, \`type\`, \`scroll\`, \`action\`, \`adjust\`, \`wait_for\`, \`back\`, \`go\`; each returns the new screen as text, so \`screen\` is rarely needed.
Targets for tap/action/adjust: exact or partial label/value text, "#3" (number from the last listing) or "id:identifier".
Use \`screenshot\` only to judge visuals; pass \`element\` to crop to one element. Several devices can run at once:
pass \`device\` (name, UDID or "booted") to every call.
Other agent sessions may use the same simulators. Call \`claim_device\` first to get one of your own (with \`from\` and \`bundleId\` it copies the app and its settings); a device another session holds is read-only for you.${latest ? `\n\n${updateHint(latest)}` : ""}`;

const server = new McpServer({ name: "axbridge", version: VERSION }, { instructions: INSTRUCTIONS });
let updateMentioned = false;

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type ToolResult = { content: Content[]; _cannotActivate?: boolean };

function text(t: string): ToolResult {
  return { content: [{ type: "text" as const, text: t }] };
}

type Wrapped = (args: Record<string, unknown>) => Promise<{ content: Content[]; isError?: boolean }>;
const handlers = new Map<string, Wrapped>();
const toolShapes = new Map<string, z.ZodRawShape>();

function tool<S extends z.ZodRawShape>(
  name: string,
  description: string,
  shape: S,
  handler: (args: z.infer<z.ZodObject<S>>) => Promise<ToolResult>,
) {
  toolShapes.set(name, shape);
  const wrapped = async (args: z.infer<z.ZodObject<S>>) => {
    const start = Date.now();
    const recordArgs = args as Record<string, unknown>;
    const deviceArg = typeof recordArgs.device === "string" ? recordArgs.device : undefined;
    const bundleArg = typeof recordArgs.bundleId === "string" ? recordArgs.bundleId : undefined;
    // Never log typed text, env vars, or push payloads — only safe target identifiers.
    const targetArg =
      typeof recordArgs.target === "string"
        ? recordArgs.target
        : typeof recordArgs.element === "string"
          ? recordArgs.element
          : undefined;

    try {
      const rawResult = await handler(args);
      const cannotActivate = Boolean(rawResult._cannotActivate);
      const result: { content: Content[] } = { content: rawResult.content };
      if (latest && !updateMentioned) {
        updateMentioned = true;
        result.content.push({ type: "text", text: `\n${updateHint(latest)}` });
      }
      const textOut = result.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text)
        .join("\n");

      await recordEvent({
        ts: new Date().toISOString(),
        sessionId: SESSION_ID,
        source: "mcp",
        tool: name,
        durationMs: Date.now() - start,
        ok: !cannotActivate,
        ...(cannotActivate ? { errorKind: "cannot_activate" as const, error: textOut } : {}),
        device: deviceArg,
        bundleId: bundleArg,
        target: targetArg,
        elementCount: countScreenElements(textOut),
        outputChars: textOut.length,
      });

      return result;
    } catch (error) {
      const message = (error as Error).message || String(error);
      await recordEvent({
        ts: new Date().toISOString(),
        sessionId: SESSION_ID,
        source: "mcp",
        tool: name,
        durationMs: Date.now() - start,
        ok: false,
        errorKind: classifyError(message),
        error: message,
        device: deviceArg,
        bundleId: bundleArg,
        target: targetArg,
      });
      return { content: [{ type: "text" as const, text: message }], isError: true };
    }
  };
  handlers.set(name, wrapped as unknown as Wrapped);
  server.registerTool(name, { description, inputSchema: shape }, wrapped as never);
}

const device = z.string().optional().describe('Simulator name, UDID or "booted" (default). Required when several are booted.');

function describeDevice(d: Device): string {
  return `${d.name} (${d.runtime}) ${d.udid} ${d.state}`;
}

async function bootedDevice(query?: string): Promise<Device> {
  const d = await resolveDevice(query);
  await ensureBooted(d);
  return d;
}

/** A device this session may change: leased to it, or free and leased now. */
async function ownDevice(query?: string, opts: { boot?: boolean } = {}): Promise<Device> {
  const d = await resolveDevice(query);
  await acquire(d.udid, d.name);
  if (opts.boot !== false) await ensureBooted(d);
  return d;
}

async function readOnlyNote(d: Device): Promise<string> {
  await touchOwn(d.udid).catch(() => undefined);
  const lease = await foreignLease(d.udid);
  return lease ? `\n\n(read only: ${d.name} is in use by another ${describeLease(lease)})` : "";
}

// MARK: Devices

tool("devices", "List simulators with name, runtime, UDID and state. Booted ones first.", {
  all: z.boolean().optional().describe("Include unavailable devices"),
}, async ({ all }) => {
  const list = (await listDevices())
    .filter((d) => all || d.available)
    .sort((a, b) => Number(b.state === "Booted") - Number(a.state === "Booted") || a.name.localeCompare(b.name));
  const leases = new Map((await readLeases()).map((l) => [l.udid, l]));
  const line = (d: Device) => {
    const lease = leases.get(d.udid);
    const tag = !lease ? "" : lease.owner === OWNER ? " [yours]" : ` [in use: "${lease.label}"]`;
    return describeDevice(d) + tag;
  };
  return text(list.map(line).join("\n") || "no simulators");
});

tool("boot", "Boot a simulator and wait until it is ready. Optionally open Device Hub or Simulator.app to watch.", {
  device: z.string().describe("Name or UDID"),
  show: z.boolean().optional().describe("Open Device Hub (Xcode 27+) or Simulator.app"),
}, async ({ device: query, show }) => {
  const d = await bootedDevice(query);
  let viewerNote = "";
  if (show) {
    const viewer = await openDeviceViewer(d.udid);
    viewerNote = ` (${viewer.name} opened)`;
  }
  return text(`booted: ${describeDevice({ ...d, state: "Booted" })}${viewerNote}`);
});

tool("shutdown", 'Shut down a simulator, or every booted one with device "all" (skips devices other sessions use).', { device }, async ({ device: query }) => {
  if (query === "all") {
    const others = new Map((await readLeases()).filter((l) => l.owner !== OWNER).map((l) => [l.udid, l]));
    const booted = (await listDevices()).filter((d) => d.state === "Booted");
    const skipped: string[] = [];
    for (const d of booted) {
      if (others.has(d.udid)) skipped.push(d.name);
      else await simctl(["shutdown", d.udid]).catch(() => undefined);
      await release(d.udid);
    }
    return text(skipped.length ? `shut down ${booted.length - skipped.length}; kept ${skipped.join(", ")} (in use by other sessions)` : "all simulators shut down");
  }
  const d = await ownDevice(query, { boot: false });
  await simctl(["shutdown", d.udid]);
  await release(d.udid);
  return text(`shut down: ${d.name}`);
});

tool("create_device", 'Create a simulator, e.g. name "Test 13 mini", type "iPhone 13 mini". Runtime defaults to the newest iOS.', {
  name: z.string(),
  type: z.string().describe('Device type name as in `xcrun simctl list devicetypes`, e.g. "iPhone 17"'),
  runtime: z.string().optional().describe('e.g. "iOS 27.2"; newest iOS when omitted'),
}, async ({ name, type, runtime }) => {
  const raw = JSON.parse(await simctl(["list", "runtimes", "--json"])) as {
    runtimes: Array<{ identifier: string; name: string; isAvailable: boolean; platform?: string }>;
  };
  const ios = raw.runtimes.filter((r) => r.isAvailable && r.name.startsWith("iOS"));
  const chosen = runtime ? ios.find((r) => r.name === runtime) : ios[ios.length - 1];
  if (!chosen) throw new CommandError(`No iOS runtime "${runtime}". Available: ${ios.map((r) => r.name).join(", ")}`);
  const udid = await simctl(["create", name, type, chosen.identifier]);
  return text(`created ${name} (${type}, ${chosen.name}) ${udid}`);
});

// MARK: App lifecycle

const launchShape = {
  device,
  reset: z.enum(["keep", "fresh"]).optional().describe("fresh deletes the app's data first, like a new install"),
  args: z.array(z.string()).optional().describe("Extra launch arguments"),
  env: z.record(z.string(), z.string()).optional().describe("Environment variables for the app"),
  defaults: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional()
    .describe("UserDefaults to write before launch, e.g. to mark onboarding as done"),
};

/**
 * Warns when the installed build is not the one this session installed, e.g. after a run from
 * Xcode or another tool that does not go through axbridge.
 */
async function buildChangeNote(d: Device, bundleId: string): Promise<string> {
  const lease = (await ownLeases()).find((l) => l.udid === d.udid);
  const now = await installedBuild(d.udid, bundleId);
  if (!lease || !now) return "";
  const known = lease.bundleId === bundleId ? lease.build : undefined;
  await annotate(d.udid, { bundleId, build: now });
  if (!known || sameBuild(known, now)) return "";
  return `Note: the installed ${bundleId} on ${d.name} changed since this session last ran it (binary from ${new Date(now.mtimeMs).toLocaleTimeString()}). Rebuild with build_and_run if that is not your build.\n\n`;
}

function sameBuild(a: BuildStamp | undefined, b: BuildStamp | undefined): boolean {
  if (!a || !b) return false;
  return a.hash && b.hash ? a.hash === b.hash : a.size === b.size && a.mtimeMs === b.mtimeMs;
}

async function isRunning(udid: string, bundleId: string): Promise<boolean> {
  const jobs = await simctl(["spawn", udid, "launchctl", "list"]).catch(() => undefined);
  return jobs === undefined || jobs.includes(`UIKitApplication:${bundleId}[`);
}

async function stampInstall(d: Device, bundleId: string): Promise<void> {
  await annotate(d.udid, { bundleId, build: await installedBuild(d.udid, bundleId) });
}

async function launchApp(d: Device, bundleId: string, opts: {
  reset?: "keep" | "fresh"; args?: string[]; env?: Record<string, string>; defaults?: Record<string, string | number | boolean>;
}): Promise<string> {
  // SwiftUI only builds its accessibility tree while accessibility is on.
  for (const key of ["ApplicationAccessibilityEnabled", "AutomationEnabled"]) {
    await simctl(["spawn", d.udid, "defaults", "write", "com.apple.Accessibility", key, "-bool", "true"]);
  }
  // The swipe-typing tutorial covers half the screen the first time a field is focused.
  for (const domain of ["com.apple.Preferences", "com.apple.keyboard.preferences"]) {
    await simctl(["spawn", d.udid, "defaults", "write", domain, "DidShowContinuousPathIntroduction", "-bool", "true"]);
  }
  // terminate on an app that is not running waits several seconds for nothing.
  if (await isRunning(d.udid, bundleId)) await simctl(["terminate", d.udid, bundleId]).catch(() => undefined);
  if (opts.reset === "fresh") await wipeAppData(d.udid, bundleId);
  await writeDefaults(d.udid, bundleId, opts.defaults ?? {});
  const note = await buildChangeNote(d, bundleId);
  const session = await newSession(d.udid, bundleId);
  const env: NodeJS.ProcessEnv = { ...process.env, SIMCTL_CHILD_AXBRIDGE_PORT: String(session.port), SIMCTL_CHILD_AXBRIDGE_TOKEN: session.token };
  for (const [k, v] of Object.entries(opts.env ?? {})) env[`SIMCTL_CHILD_${k}`] = v;
  await simctl(["launch", "--terminate-running-process", d.udid, bundleId, "--axbridge", ...(opts.args ?? [])], { env });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const reply = await call(session, "GET", "/screen", "", 2_000);
      if (reply.status === 200 && !reply.text.startsWith("(empty")) return `${note}${bundleId} running on ${d.name}\n\n${reply.text}`;
    } catch {
      // still launching
    }
    await sleep(700);
  }
  throw new CommandError(`${bundleId} launched on ${d.name}, but the bridge did not answer within 30 s. Is AXBridge.start() called in a Debug build?`);
}

tool("launch", "Launch an installed app with the bridge and return its first screen as text.", {
  bundleId: z.string(), ...launchShape,
}, async ({ device: query, bundleId, ...opts }) => text(await launchApp(await ownDevice(query), bundleId, opts)));

tool("build_and_run", "Build an Xcode scheme for the simulator (Debug), install and launch it with the bridge. Pass devices to build once and run on several simulators at the same time.", {
  project: z.string().optional().describe(".xcodeproj path"),
  workspace: z.string().optional().describe(".xcworkspace path"),
  scheme: z.string(),
  configuration: z.string().optional().describe("Default Debug; the bridge exists only in Debug"),
  devices: z.array(z.string()).min(1).max(8).optional().describe("Several simulators; replaces device"),
  ...launchShape,
}, async ({ device: query, devices: queries, project, workspace, scheme, configuration, ...opts }) => {
  const targets: Device[] = [];
  for (const q of queries ?? [query]) targets.push(await ownDevice(q));
  const built = await buildForSimulator({ project, workspace, scheme, udid: targets[0].udid, configuration: configuration ?? "Debug" });
  const results = await Promise.all(targets.map(async (d) => {
    try {
      await simctl(["install", d.udid, built.appPath]);
      await stampInstall(d, built.bundleId);
      return await launchApp(d, built.bundleId, opts);
    } catch (error) {
      return `${d.name}: ${(error as Error).message}`;
    }
  }));
  return text(targets.length === 1 ? results[0] : results.map((r, i) => `=== ${targets[i].name} ===\n${r}`).join("\n\n"));
});

tool("install", "Install a .app bundle built for the simulator.", { device, appPath: z.string() }, async ({ device: query, appPath }) => {
  const d = await ownDevice(query);
  await simctl(["install", d.udid, appPath]);
  const bundleId = await bundleIdOf(appPath);
  await stampInstall(d, bundleId);
  return text(`installed ${bundleId} on ${d.name}`);
});

tool("terminate", "Quit an app.", { device, bundleId: z.string() }, async ({ device: query, bundleId }) => {
  const d = await ownDevice(query, { boot: false });
  await simctl(["terminate", d.udid, bundleId]);
  return text(`terminated ${bundleId}`);
});

tool("uninstall", "Remove an app and its data.", { device, bundleId: z.string() }, async ({ device: query, bundleId }) => {
  const d = await ownDevice(query, { boot: false });
  await simctl(["uninstall", d.udid, bundleId]);
  return text(`uninstalled ${bundleId}`);
});

// MARK: Reading and acting as text

async function bridgeCall(
  query: string | undefined,
  method: "GET" | "POST",
  path: string,
  body = "",
  opts: { timeoutMs?: number; headers?: Record<string, string>; read?: boolean } = {},
): Promise<ToolResult> {
  const d = opts.read ? await resolveDevice(query) : await ownDevice(query, { boot: false });
  const reply = await call(await sessionFor(d.udid), method, path, body, opts.timeoutMs, opts.headers);
  if (reply.status === 202) {
    return { content: [{ type: "text" as const, text: reply.text }], _cannotActivate: true };
  }
  if (reply.status >= 400) throw new CommandError(reply.text);
  return text(opts.read ? reply.text + (await readOnlyNote(d)) : reply.text);
}

tool("screen", "The current screen as text: number, kind, label = value, id, actions, centre point.", { device },
  ({ device: q }) => bridgeCall(q, "GET", "/screen", "", { read: true }));

tool("tap", 'Activate an element by text, "#n" from the last listing or "id:identifier", or touch a point with x and y (screen points, as in the listing). Elements that cannot be activated are touched at their centre. Returns the new screen.', {
  target: z.string().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  duration: z.number().min(0).max(5).optional().describe("Seconds to hold, for a long press"),
  device,
}, async ({ target, x, y, duration, device: q }) => {
  const touch = (body: object) =>
    bridgeCall(q, "POST", "/touch", JSON.stringify(body), { headers: { "Content-Type": "application/json" } }).catch((error: Error) => {
      if (/^GET \/screen/.test(error.message)) {
        throw new CommandError("The app's AXBridge package is older than 0.3.0 and cannot touch points or long-press. Raise it to 0.3.0 and rebuild.");
      }
      throw error;
    });
  if (x !== undefined && y !== undefined) return touch({ x, y, duration: duration ?? 0 });
  if (!target) throw new CommandError("Pass target, or x and y.");
  if (duration) return touch({ target, duration });
  try {
    return await bridgeCall(q, "POST", "/tap", target);
  } catch (error) {
    // Content that is still loading: give it a moment instead of making the agent retry.
    if (!/^not found:/.test((error as Error).message) || /^#\d+$/.test(target)) throw error;
    await bridgeCall(q, "POST", "/wait", JSON.stringify({ target, state: "appear", timeoutMs: 2_000 }), {
      timeoutMs: 7_000, headers: { "Content-Type": "application/json" }, read: true,
    }).catch(() => undefined);
    return bridgeCall(q, "POST", "/tap", target);
  }
});

tool("type", "Insert text into the focused field (tap it first). No keyboard needed; any characters work.", {
  text: z.string(),
  clear: z.boolean().optional().describe("Empty the field first"),
  submit: z.boolean().optional().describe("Press Return/Search after typing"),
  device,
}, async ({ text: value, clear, submit, device: q }) => {
  if (clear) await bridgeCall(q, "POST", "/clear");
  return bridgeCall(q, "POST", "/type", value, {
    headers: submit ? { "X-AXBridge-Submit": "1" } : undefined,
  });
});

tool("scroll", "Scroll the main scroll view, or scroll until a target element becomes visible.", {
  direction: z.enum(["down", "up", "top", "bottom", "left", "right"]).optional(),
  target: z.string().optional().describe("Scroll until this element becomes visible"),
  maxSwipes: z.number().int().min(1).max(25).optional(),
  device,
}, ({ direction, target, maxSwipes, device: q }) => {
  if (target) {
    return bridgeCall(
      q,
      "POST",
      "/scroll",
      JSON.stringify({ direction: direction ?? "down", target, maxSwipes: maxSwipes ?? 8 }),
      { headers: { "Content-Type": "application/json" } },
    );
  }
  return bridgeCall(q, "POST", "/scroll", direction ?? "down");
});

tool("action", "Trigger a custom accessibility action on an element (e.g. SwiftUI .swipeActions like Delete or Pin).", {
  target: z.string().describe('Element by text, "#n", or "id:identifier"'),
  action: z.string().describe("Action name as listed in actions:[...]"),
  device,
}, ({ target, action, device: q }) =>
  bridgeCall(q, "POST", "/action", JSON.stringify({ target, action }), {
    headers: { "Content-Type": "application/json" },
  }),
);

tool("adjust", "Increment or decrement an adjustable control (Slider, Stepper, Picker).", {
  target: z.string().describe('Element by text, "#n", or "id:identifier"'),
  direction: z.enum(["increment", "decrement"]),
  steps: z.number().int().min(1).max(20).optional().describe("Number of adjustment steps (default 1)"),
  device,
}, ({ target, direction, steps, device: q }) =>
  bridgeCall(q, "POST", "/adjust", JSON.stringify({ target, direction, steps: steps ?? 1 }), {
    headers: { "Content-Type": "application/json" },
  }),
);

tool("wait_for", "Wait for an element or text to appear or disappear on screen.", {
  target: z.string().describe('Element by text, "#n", or "id:identifier"'),
  state: z.enum(["appear", "disappear"]).optional().describe("Default appear"),
  timeoutMs: z.number().int().min(200).max(60_000).optional().describe("Timeout in ms (default 10000)"),
  device,
}, ({ target, state, timeoutMs, device: q }) => {
  const waitMs = timeoutMs ?? 10_000;
  return bridgeCall(
    q,
    "POST",
    "/wait",
    JSON.stringify({ target, state: state ?? "appear", timeoutMs: waitMs }),
    { timeoutMs: waitMs + 5_000, headers: { "Content-Type": "application/json" }, read: true },
  );
});

tool("back", "Close the top sheet, or pop the navigation stack.", { device }, ({ device: q }) => bridgeCall(q, "POST", "/back"));

tool("go", "Open a deep link inside the app (no system prompt when the app passes openURL to AXBridge.start).", {
  url: z.string(), device,
}, ({ url, device: q }) => bridgeCall(q, "POST", "/go", url));

// MARK: Device state & logs

tool("logs", "Read recent simulator logs for an app or process (crashes, console output, errors).", {
  bundleId: z.string().optional().describe("Filter logs by bundle identifier (defaults to active axbridge session)"),
  process: z.string().optional().describe("Filter logs by process name"),
  seconds: z.number().int().min(1).max(3600).optional().describe("Lookback window in seconds (default 30)"),
  lines: z.number().int().min(1).max(500).optional().describe("Maximum lines to return (default 80)"),
  device,
}, async ({ bundleId, process: proc, seconds, lines, device: q }) => {
  const d = await resolveDevice(q);
  const activeBundle = !bundleId && !proc ? (await listSessions()).find((s) => s.udid === d.udid)?.bundleId : bundleId;
  await touchOwn(d.udid).catch(() => undefined);
  const output = await readSimulatorLogs(d.udid, { bundleId: activeBundle, process: proc, seconds, lines });
  return text(output);
});

tool("set_location", "Set the simulated GPS position.", {
  latitude: z.number(), longitude: z.number(), device,
}, async ({ latitude, longitude, device: q }) => {
  const d = await ownDevice(q);
  await simctl(["location", d.udid, "set", `${latitude},${longitude}`]);
  return text(`location ${latitude},${longitude} on ${d.name}`);
});

tool("set_appearance", "Switch light or dark mode.", { mode: z.enum(["light", "dark"]), device }, async ({ mode, device: q }) => {
  const d = await ownDevice(q);
  await simctl(["ui", d.udid, "appearance", mode]);
  return text(`${mode} mode on ${d.name}`);
});

const TEXT_SIZES = [
  "extra-small", "small", "medium", "large", "extra-large", "extra-extra-large", "extra-extra-extra-large",
  "accessibility-medium", "accessibility-large", "accessibility-extra-large", "accessibility-extra-extra-large",
  "accessibility-extra-extra-extra-large",
] as const;

tool("set_text_size", "Set Dynamic Type. large is the default; accessibility-* are the largest.", {
  size: z.enum(TEXT_SIZES), device,
}, async ({ size, device: q }) => {
  const d = await ownDevice(q);
  await simctl(["ui", d.udid, "content_size", size]);
  return text(`text size ${size} on ${d.name}`);
});

tool("status_bar", "Clean status bar for screenshots (9:41, full battery and signal), or clear the override.", {
  clear: z.boolean().optional(), time: z.string().optional().describe('Default "9:41"'), device,
}, async ({ clear, time, device: q }) => {
  const d = await ownDevice(q);
  if (clear) {
    await simctl(["status_bar", d.udid, "clear"]);
    return text("status bar override cleared");
  }
  await simctl(["status_bar", d.udid, "override", "--time", time ?? "9:41", "--batteryState", "charged", "--batteryLevel", "100",
    "--cellularMode", "active", "--cellularBars", "4", "--wifiBars", "3", "--dataNetwork", "wifi"]);
  return text(`status bar ${time ?? "9:41"} on ${d.name}`);
});

tool("permission", "Grant, revoke or reset a privacy permission without the system prompt.", {
  bundleId: z.string(),
  action: z.enum(["grant", "revoke", "reset"]),
  service: z.enum(["all", "calendar", "contacts-limited", "contacts", "location", "location-always", "photos-add", "photos",
    "media-library", "microphone", "motion", "reminders", "siri", "camera", "notifications"]),
  device,
}, async ({ bundleId, action, service, device: q }) => {
  const d = await ownDevice(q);
  await simctl(["privacy", d.udid, action, service, bundleId]);
  return text(`${action} ${service} for ${bundleId}`);
});

tool("push", "Deliver a push notification payload to the app.", {
  bundleId: z.string(), payload: z.record(z.string(), z.unknown()).describe('APNs JSON, e.g. {"aps":{"alert":"Hello"}}'), device,
}, async ({ bundleId, payload, device: q }) => {
  const d = await ownDevice(q);
  const dir = await mkdtemp(join(tmpdir(), "axbridge-push-"));
  try {
    const file = join(dir, "payload.json");
    await writeFile(file, JSON.stringify(payload));
    await simctl(["push", d.udid, bundleId, file]);
    return text(`push delivered to ${bundleId}`);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

// MARK: Images

tool("screenshot", "Screenshot as a small JPEG for visual checks. element crops to one element; the full PNG path is returned too.", {
  device,
  element: z.string().optional().describe("Crop to this element (same targets as tap)"),
  width: z.number().int().min(200).max(1600).optional().describe("Pixel width of the returned image, default 500"),
  name: z.string().optional().describe("File name stem"),
}, async ({ device: q, element, width, name }) => {
  const d = await bootedDevice(q);
  let crop;
  if (element) {
    const reply = await call(await sessionFor(d.udid), "POST", "/frame", element);
    if (reply.status !== 200) throw new CommandError(reply.text);
    const [x, y, w, h, scale] = reply.text.split(" ").map(Number);
    crop = { x, y, w, h, scale };
  }
  await touchOwn(d.udid).catch(() => undefined);
  const shot = await screenshot(d.udid, { name, width: width ?? 500, crop });
  return { content: [{ type: "image", data: shot.data, mimeType: "image/jpeg" }, { type: "text", text: `full: ${shot.full}` }] };
});

tool("screenshots", "The same moment on several simulators, e.g. to compare layouts across widths.", {
  devices: z.array(z.string()).min(1).max(6), width: z.number().int().min(200).max(1000).optional(),
}, async ({ devices: queries, width }) => {
  const content: Content[] = [];
  for (const q of queries) {
    const d = await bootedDevice(q);
    const shot = await screenshot(d.udid, { name: `${d.name}-${Date.now()}`, width: width ?? 400 });
    content.push({ type: "text", text: `${d.name}: ${shot.full}` }, { type: "image", data: shot.data, mimeType: "image/jpeg" });
  }
  return { content };
});

tool("record_start", "Start a screen recording (H.264 .mov). Returns once frames are being written.", { device }, async ({ device: q }) => {
  const d = await ownDevice(q);
  return text(`recording ${d.name} → ${await startRecording(d.udid, d.name)}`);
});

tool("record_stop", "Stop the recording. gif makes a small GIF, frames returns that many evenly spaced frames as one image (needs ffmpeg).", {
  gif: z.boolean().optional(),
  frames: z.number().int().min(2).max(16).optional().describe("Number of frames in the contact sheet"),
  device,
}, async ({ gif, frames, device: q }) => {
  const d = await resolveDevice(q);
  const r = await stopRecording(d.udid, d.name, { gif, frames });
  const lines = [`saved ${r.path}`];
  if (r.gif) lines.push(`gif ${r.gif}`);
  if (r.sheet) lines.push(`frames ${r.sheet.path}`);
  if (r.note) lines.push(r.note);
  const content: Content[] = [{ type: "text", text: lines.join("\n") }];
  if (r.sheet) content.push({ type: "image", data: r.sheet.data, mimeType: "image/jpeg" });
  return { content };
});

tool("compare", "Pixel-compare the current screen (or an image file) with a reference PNG. Returns the share of differing pixels and a diff image.", {
  reference: z.string().describe("Reference PNG path"),
  actual: z.string().optional().describe("PNG path; takes a fresh screenshot of device when omitted"),
  threshold: z.number().min(0).max(1).optional().describe("Per-pixel colour tolerance, default 0.1"),
  device,
}, async ({ reference, actual, threshold, device: q }) => {
  let actualPath = actual;
  if (!actualPath) {
    const d = await bootedDevice(q);
    actualPath = (await screenshot(d.udid, { width: 400 })).full;
  }
  const result = await compare(actualPath, reference, threshold ?? 0.1);
  return text(`${result.diffPercent}% of pixels differ (${result.diffPixels}). Diff image: ${result.diffImage}`);
});

// MARK: Sharing simulators between sessions

tool("claim_device", "Reserve a simulator for this session so no other session installs over your app. Without device it takes a free pool simulator (axbridge-<type>-N) or creates one; the first boot of a new one takes a minute or two. from copies the app and its settings from another simulator, so a new device skips onboarding.", {
  device: z.string().optional().describe("A specific simulator; force takes it over from another session"),
  type: z.string().optional().describe('Device type for a free or new simulator, e.g. "iPhone 17 Pro"; defaults to the type of from'),
  from: z.string().optional().describe("Simulator to copy the app and its state from"),
  bundleId: z.string().optional().describe("App to copy from the source simulator"),
  copy: z.enum(["prefs", "data"]).optional().describe("prefs (default): UserDefaults only; data: Documents and Library too"),
  force: z.boolean().optional(),
}, async ({ device: query, type, from, bundleId, copy, force }) => {
  const source = from ? await resolveDevice(from) : undefined;
  if (bundleId && !source) throw new CommandError("bundleId needs from: the simulator to copy the app from.");
  const { device: d, how } = await claim({ device: query, type, from: source, force });
  const lines = [`${d.name} ${d.udid} (${how}) is yours. Pass device "${d.name}" to every call.`];
  if (source && bundleId) {
    lines.push(await cloneApp(source, d, bundleId, copy ?? "prefs"));
  }
  return text(lines.join("\n"));
});

async function cloneApp(source: Device, target: Device, bundleId: string, scope: "prefs" | "data"): Promise<string> {
  const app = await appBundle(source.udid, bundleId);
  if (!app) throw new CommandError(`${bundleId} is not installed on ${source.name}.`);
  const sourceBuild = await installedBuild(source.udid, bundleId);
  const targetBuild = await installedBuild(target.udid, bundleId);
  const installed = !sameBuild(sourceBuild, targetBuild);
  if (installed) {
    // simctl refuses a bundle inside another simulator's container ("Failed to create promise").
    const dir = await mkdtemp(join(tmpdir(), "axbridge-app-"));
    try {
      const copy = join(dir, basename(app));
      await cp(app, copy, { recursive: true });
      await simctl(["install", target.udid, copy]);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    await stampInstall(target, bundleId);
  }
  const copied = await copyAppState(source.udid, target.udid, bundleId, scope);
  return `${installed ? "installed" : "kept"} ${bundleId} from ${source.name}; copied ${copied.join(", ") || "nothing (no saved state)"}. Start it with launch.`;
}

tool("copy_prefs", "Copy an app's UserDefaults (or all its data) from one simulator to another, e.g. to skip onboarding on a fresh device. Installs the app on the target if it is missing.", {
  bundleId: z.string(),
  from: z.string().describe("Source simulator"),
  device: z.string().optional().describe("Target simulator"),
  copy: z.enum(["prefs", "data"]).optional().describe("prefs (default) or data"),
}, async ({ bundleId, from, device: q, copy }) => {
  const source = await resolveDevice(from);
  const target = await ownDevice(q);
  if (source.udid === target.udid) throw new CommandError("from and device are the same simulator.");
  return text(await cloneApp(source, target, bundleId, copy ?? "prefs"));
});

tool("release_device", "Give a reserved simulator back (all of this session's when device is omitted). Pool simulators (axbridge-*) shut down.", {
  device: z.string().optional(),
}, async ({ device: q }) => {
  const mine = await ownLeases();
  const targets = q ? [await resolveDevice(q)].filter((d) => mine.some((l) => l.udid === d.udid)) : mine.map((l) => ({ udid: l.udid, name: l.name }));
  if (targets.length === 0) return text(q ? `${q} is not reserved by this session.` : "This session holds no simulators.");
  for (const d of targets) {
    await release(d.udid);
    await shutdownPoolDevice(d, true);
  }
  return text(`released ${targets.map((d) => d.name + (isPoolDevice(d) ? " (shut down)" : "")).join(", ")}`);
});

tool("sessions", "Which session holds which simulator: folder, app, last activity.", {}, async () => {
  const leases = await readLeases();
  if (leases.length === 0) return text("No simulator is reserved.");
  const now = Date.now();
  return text(leases.map((l) => {
    const who = l.owner === OWNER ? "this session" : `"${l.label}" (pid ${l.pid})`;
    const idle = Math.round((now - l.lastActive) / 60_000);
    const build = l.build ? `, build ${new Date(l.build.mtimeMs).toLocaleTimeString()}` : "";
    return `${l.name}: ${who}${l.bundleId ? `, ${l.bundleId}` : ""}${build}, active ${idle} min ago`;
  }).join("\n"));
});

const FANOUT_TOOLS = ["launch", "screen", "tap", "type", "scroll", "back", "go", "wait_for", "action", "adjust", "terminate",
  "set_appearance", "set_text_size", "set_location", "status_bar", "permission"] as const;

tool("fanout", "Run one tool on several simulators at the same time and return each result, e.g. go to the same deep link on 13 mini, 17 and Pro Max.", {
  tool: z.enum(FANOUT_TOOLS),
  args: z.record(z.string(), z.unknown()).optional().describe("Arguments for the tool, without device"),
  devices: z.array(z.string()).min(1).max(8),
}, async ({ tool: name, args, devices: queries }) => {
  const handler = handlers.get(name);
  if (!handler) throw new CommandError(`Unknown tool ${name}`);
  const parsed = z.object((toolShapes.get(name) ?? {}) as z.ZodRawShape).safeParse({ ...args });
  if (!parsed.success) throw new CommandError(`Arguments for ${name}: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  const results = await Promise.all(queries.map(async (q) => {
    const r = await handler({ ...parsed.data, device: q });
    const out = r.content.filter((c): c is { type: "text"; text: string } => c.type === "text").map((c) => c.text).join("\n");
    return r.isError ? `error: ${out}` : out;
  }));
  return text(queries.map((q, i) => `=== ${q} ===\n${results[i]}`).join("\n\n"));
});

// MARK: Analytics & Updates

tool("analytics", "View local axbridge usage analytics, latency metrics, token savings, and improvement suggestions.", {
  days: z.number().int().min(1).max(365).optional().describe("Limit summary to last N days"),
  reset: z.boolean().optional().describe("Clear recorded local analytics"),
}, async ({ days, reset }) => {
  if (reset) {
    await resetAnalytics();
    return text("Local analytics cleared.");
  }
  const events = await readAnalyticsEvents({ days });
  const summary = summarizeAnalytics(events, { days });
  return text(formatAnalyticsReport(summary, { color: false }));
});

async function findPins(root: string, depth = 0, found: string[] = []): Promise<string[]> {
  if (depth > 5 || found.length > 20) return found;
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") && entry.name !== ".mcp.json" && entry.name !== ".cursor" && entry.name !== ".codex") continue;
    if (["node_modules", "DerivedData", "build", "Pods", ".build"].includes(entry.name)) continue;
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      await findPins(path, depth + 1, found);
    } else if (/^(Package\.swift|Package\.resolved|project\.yml|project\.pbxproj|\.mcp\.json|mcp\.json|config\.toml)$/.test(entry.name)) {
      const lines = (await readFile(path, "utf8").catch(() => "")).split("\n");
      lines.forEach((line, i) => {
        if (/axbridge/i.test(line) && /\d+\.\d+\.\d+|revision|version/i.test(line)) found.push(`${path}:${i + 1}: ${line.trim()}`);
      });
    }
  }
  return found;
}

tool("update", "Check for a newer axbridge, preload it for npx and list where the app and agent configs pin a version.", {
  project: z.string().optional().describe("App repository to search for version pins (Package.swift, Package.resolved, project.yml, MCP configs)"),
}, async ({ project }) => {
  const newest = await newerVersion(5000);
  const lines: string[] = [];
  if (!newest) {
    lines.push(`axbridge-mcp ${VERSION} is the newest version (or npm is unreachable).`);
  } else {
    await run("npx", ["-y", `axbridge-mcp@${newest}`, "--version"], { timeoutMs: 180_000 });
    lines.push(
      `axbridge ${newest} is available, this server runs ${VERSION}. npx now has ${newest} cached.`,
      "1. Restart the axbridge MCP server so the new version runs (Claude Code: /mcp, then reconnect axbridge; Codex and Cursor: restart the session). If a config pins a version, raise it.",
      `2. Raise the AXBridge Swift package to ${newest} (tag v${newest}) and rebuild the app; app and server should run the same version.`,
      `Release notes: https://github.com/jx-grxf/axbridge/releases/tag/v${newest}`,
    );
  }
  if (project) {
    const pins = await findPins(project);
    lines.push("", pins.length ? `Version pins in ${project}:\n${pins.join("\n")}` : `No axbridge version pins found in ${project}.`);
  }
  return text(lines.join("\n"));
});

let exiting = false;
function shutdownSession(): void {
  if (exiting) return;
  exiting = true;
  stopAllRecordings();
  for (const lease of releaseAllSync()) shutdownPoolDevice(lease);
}
process.on("exit", shutdownSession);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => process.exit(0));
}
// The client closing stdin is how most agents end a stdio server.
process.stdin.on("end", () => process.exit(0));

const transport = new StdioServerTransport();
await server.connect(transport);
