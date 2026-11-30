import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { run, sleep, CommandError } from "./exec.js";
import { OUTPUT_DIR } from "./images.js";

interface Recording {
  process: ChildProcess;
  path: string;
  output: string;
}

const recordings = new Map<string, Recording>();

/** Resolves once simctl reports that frames are being written, so the next action is on video. */
export async function startRecording(udid: string, name: string): Promise<string> {
  if (recordings.has(udid)) throw new CommandError(`Already recording ${name}`);
  await mkdir(OUTPUT_DIR, { recursive: true });
  const path = join(OUTPUT_DIR, `${name.replace(/\W+/g, "-")}-${Date.now()}.mov`);
  const child = spawn("xcrun", ["simctl", "io", udid, "recordVideo", "--codec=h264", "--force", path], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const rec: Recording = { process: child, path, output: "" };
  const started = new Promise<boolean>((resolve) => {
    const onData = (chunk: Buffer) => {
      rec.output += chunk.toString();
      if (/Recording started/.test(rec.output)) resolve(true);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("exit", () => resolve(false));
    child.once("error", () => resolve(false));
  });
  const ok = await Promise.race([started, sleep(10_000).then(() => false)]);
  if (!ok) {
    child.kill("SIGINT");
    const detail = rec.output.trim().split("\n").filter((l) => !/^Note:/.test(l)).slice(-3).join(" ");
    throw new CommandError(`Recording on ${name} did not start${detail ? `: ${detail}` : ""}. Is the simulator booted?`);
  }
  recordings.set(udid, rec);
  return path;
}

export interface StoppedRecording {
  path: string;
  gif?: string;
  sheet?: { path: string; data: string };
  note?: string;
}

async function ffmpeg(): Promise<string | undefined> {
  for (const candidate of ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"]) {
    if (await stat(candidate).then(() => true, () => false)) return candidate;
  }
  return run("/usr/bin/which", ["ffmpeg"]).catch(() => undefined);
}

async function durationOf(ffmpegPath: string, file: string): Promise<number> {
  const probe = ffmpegPath.replace(/ffmpeg$/, "ffprobe");
  const out = await run(probe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]).catch(() => "");
  const seconds = Number.parseFloat(out);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 1;
}

export async function stopRecording(udid: string, name: string, opts: { gif?: boolean; frames?: number } = {}): Promise<StoppedRecording> {
  const rec = recordings.get(udid);
  if (!rec) throw new CommandError(`No recording running on ${name}`);
  recordings.delete(udid);
  const finished = rec.process.exitCode !== null || rec.process.signalCode !== null;
  if (!finished) {
    const exited = new Promise((r) => rec.process.once("exit", r));
    rec.process.kill("SIGINT");
    await Promise.race([exited, sleep(15_000)]);
  }
  const saved = await stat(rec.path).then((s) => s.size > 0, () => false);
  if (!saved) throw new CommandError(`The recording on ${name} produced no file. Is the simulator booted?`);

  const result: StoppedRecording = { path: rec.path };
  if (!opts.gif && !opts.frames) return result;
  const bin = await ffmpeg();
  if (!bin) {
    result.note = "GIF and frames need ffmpeg (brew install ffmpeg); only the .mov was saved.";
    return result;
  }
  const stem = rec.path.replace(/\.mov$/, "");
  if (opts.gif) {
    const gif = `${stem}.gif`;
    await run(bin, ["-y", "-v", "error", "-i", rec.path, "-vf",
      "fps=12,scale=360:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer", gif], { timeoutMs: 120_000 });
    result.gif = gif;
  }
  if (opts.frames) {
    const n = Math.max(2, Math.min(16, Math.round(opts.frames)));
    const cols = Math.min(n, n <= 4 ? n : Math.ceil(Math.sqrt(n * 2)));
    const rows = Math.ceil(n / cols);
    const seconds = await durationOf(bin, rec.path);
    const sheet = `${stem}-frames.jpg`;
    // The simulator writes a frame only when the screen changes, so sample by time, not by frame.
    await run(bin, ["-y", "-v", "error", "-i", rec.path, "-vf",
      `fps=${(n / seconds).toFixed(4)},scale=220:-1,tile=${cols}x${rows}:padding=4:color=white`, "-frames:v", "1", "-q:v", "5", sheet], { timeoutMs: 120_000 });
    result.sheet = { path: sheet, data: (await readFile(sheet)).toString("base64") };
  }
  return result;
}

export function stopAllRecordings(): void {
  for (const rec of recordings.values()) rec.process.kill("SIGINT");
}
