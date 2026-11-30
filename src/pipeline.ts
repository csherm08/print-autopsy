import fs from "node:fs";
import path from "node:path";
import { analyzePrint } from "./analyze.ts";
import { loadConfig, printDir } from "./config.ts";
import { getPrint, updatePrint, type PrintRow } from "./db.ts";
import { estimateLayers, extractFrames, writeMeta } from "./frames.ts";
import { downloadVideo, listTimelapses, type RemoteVideo } from "./ftp.ts";
import { live, type EndedPrint } from "./printer.ts";

/** Work runs one job at a time so a slow fetch or analysis never overlaps another. */
let chain: Promise<void> = Promise.resolve();
function enqueue(job: () => Promise<void>): void {
  chain = chain.then(job).catch((e) => console.error("background job failed:", e));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function wantsAnalysis(p: PrintRow): boolean {
  const mode = loadConfig().analyzeMode;
  if (mode === "manual" || !p.frame_count) return false;
  return mode === "all" || p.status === "failed" || p.status === "cancelled";
}

export function queueAnalysis(id: number): void {
  updatePrint(id, { analysis_status: "queued", analysis_error: "" });
  enqueue(() => analyzePrint(id));
}

/** Turn a video on disk into numbered frames for a print. */
export async function ingestVideo(id: number, video: string): Promise<void> {
  updatePrint(id, { stage: "extracting", stage_note: "" });
  try {
    const count = await extractFrames(video, id);
    const p = getPrint(id);
    writeMeta(id, estimateLayers(count, p?.layer ?? 0));
    updatePrint(id, { frame_count: count, stage: "ready" });
  } catch (e) {
    updatePrint(id, { stage: "error", stage_note: message(e) });
  }
}

/** Wait for the printer to finish writing this print's timelapse, then download it. */
async function fetchTimelapse(id: number, preexisting: Set<string>): Promise<boolean> {
  updatePrint(id, { stage: "fetching", stage_note: "Waiting for the printer to save its timelapse" });
  let candidate: RemoteVideo | undefined;
  for (let attempt = 0; attempt < 16; attempt++) {
    await sleep(15_000);
    let videos: RemoteVideo[];
    try {
      videos = await listTimelapses();
    } catch {
      continue;
    }
    const fresh = videos.filter((v) => !preexisting.has(v.path)).sort((a, b) => a.name.localeCompare(b.name));
    const newest = fresh.pop();
    if (!newest) continue;
    // Same size on two consecutive checks means the printer has finished writing it.
    if (candidate && candidate.path === newest.path && candidate.size === newest.size && newest.size > 0) {
      const dest = path.join(printDir(id), `timelapse${path.extname(newest.name).toLowerCase()}`);
      fs.mkdirSync(printDir(id), { recursive: true });
      await downloadVideo(newest.path, dest);
      updatePrint(id, { source: "timelapse" });
      await ingestVideo(id, dest);
      return true;
    }
    candidate = newest;
  }
  return false;
}

/** Called when the watcher sees a print end. */
export function handlePrintEnded({ id, preexistingVideos }: EndedPrint): void {
  enqueue(async () => {
    let p = getPrint(id);
    if (!p) return;
    if (!p.frame_count) {
      // No live frames: fall back to the printer's own timelapse if it could have recorded one.
      let fetched = false;
      if (preexistingVideos && live.storage) {
        try {
          fetched = await fetchTimelapse(id, preexistingVideos);
        } catch (e) {
          console.error(`print ${id}: timelapse fetch failed:`, message(e));
        }
      }
      if (!fetched) {
        updatePrint(id, {
          stage: "no_frames",
          stage_note: "No frames were captured. Turn on LAN liveview on the printer so each layer can be photographed.",
        });
      }
    } else {
      updatePrint(id, { stage: "ready", stage_note: "" });
    }
    p = getPrint(id);
    if (p && wantsAnalysis(p)) {
      updatePrint(id, { analysis_status: "queued" });
      await analyzePrint(id);
    }
  });
}

/** Called for a video the user uploaded by hand. */
export function handleUpload(id: number, video: string): void {
  enqueue(async () => {
    await ingestVideo(id, video);
    const p = getPrint(id);
    if (p && wantsAnalysis(p)) {
      updatePrint(id, { analysis_status: "queued" });
      await analyzePrint(id);
    }
  });
}
