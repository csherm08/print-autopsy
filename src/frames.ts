import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { frameName, framesDir, printDir } from "./config.ts";

// ffmpeg-static is CommonJS and exports the path to its bundled binary.
const ffmpegPath = createRequire(import.meta.url)("ffmpeg-static") as string | null;

/** One stored frame. `layer` is exact for live captures and an estimate for timelapse videos. */
export interface FrameMeta {
  n: number;
  layer: number | null;
  layerApprox?: boolean;
  /** Epoch ms the frame was captured (live captures only). */
  t: number | null;
  /** Single-nozzle printers. */
  nozzle?: number | null;
  /** Multi-nozzle printers: [current, target] for each nozzle, since only one is active at a time. */
  nozzles?: [number, number][];
  bed?: number | null;
}

const metaPath = (id: number) => path.join(printDir(id), "frames.json");

export function readMeta(id: number): FrameMeta[] {
  try {
    return JSON.parse(fs.readFileSync(metaPath(id), "utf8"));
  } catch {
    return [];
  }
}

export function writeMeta(id: number, meta: FrameMeta[]): void {
  fs.mkdirSync(printDir(id), { recursive: true });
  fs.writeFileSync(metaPath(id), JSON.stringify(meta));
}

function ffmpeg(args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) return reject(new Error("ffmpeg binary not available on this platform"));
    const child = spawn(ffmpegPath, ["-hide_banner", "-nostdin", ...args], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-8000)));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve(stderr);
      else reject(new Error(signal ? `ffmpeg timed out after ${timeoutMs / 1000}s` : lastLine(stderr) || `ffmpeg exited ${code}`));
    });
  });
}

const lastLine = (s: string) => s.trim().split("\n").pop()?.trim() ?? "";
const SCALE = "scale='min(1280,iw)':-2";

/** Grab a single still from a live stream (RTSP) or any ffmpeg-readable input. */
export async function grabFrame(input: string, out: string): Promise<void> {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const pre = input.startsWith("rtsp") ? ["-rtsp_transport", "tcp"] : [];
  const tmp = `${out}.part.jpg`;
  try {
    await ffmpeg(["-loglevel", "error", ...pre, "-i", input, "-frames:v", "1", "-vf", SCALE, "-q:v", "4", "-y", tmp], 25_000);
    fs.renameSync(tmp, out);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * Split a timelapse video into numbered JPEGs, keeping at most `max` evenly spaced frames.
 * Returns how many frames were written.
 */
export async function extractFrames(video: string, id: number, max = 600): Promise<number> {
  const dir = framesDir(id);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });

  const probe = await ffmpeg(["-i", video, "-map", "0:v:0", "-c", "copy", "-f", "null", "-"], 120_000);
  const total = Number([...probe.matchAll(/frame=\s*(\d+)/g)].pop()?.[1] ?? 0);
  if (!total) throw new Error("Could not read any video frames from that file");

  const step = Math.max(1, Math.ceil(total / max));
  const select = step > 1 ? `select='not(mod(n,${step}))',` : "";
  await ffmpeg(
    ["-loglevel", "error", "-i", video, "-vf", `${select}${SCALE}`, "-fps_mode", "vfr", "-q:v", "4", path.join(dir, "%05d.jpg")],
    600_000,
  );
  const count = fs.readdirSync(dir).filter((f) => f.endsWith(".jpg")).length;
  if (!count) throw new Error("ffmpeg produced no frames");
  // Guard against a gap in numbering, which the viewer and the AI both rely on.
  if (!fs.existsSync(path.join(dir, frameName(count)))) throw new Error("Frame numbering is not contiguous");
  return count;
}

/** Timelapses hold roughly one frame per layer, so spread the layers reached across the frames. */
export function estimateLayers(count: number, lastLayer: number): FrameMeta[] {
  return Array.from({ length: count }, (_, i) => ({
    n: i + 1,
    layer: lastLayer > 0 ? Math.max(1, Math.round(((i + 1) / count) * lastLayer)) : null,
    layerApprox: lastLayer > 0 ? true : undefined,
    t: null,
  }));
}
