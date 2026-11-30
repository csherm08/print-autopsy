import fs from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { framePath, loadConfig, RAW_GCODE_BUDGET } from "./config.ts";
import { getPrint, updatePrint, type PrintRow } from "./db.ts";
import { readMeta, type FrameMeta } from "./frames.ts";
import { layerLabel, layerTable, platePath, rawExcerpt, readDigest, settingsText, type GcodeDigest } from "./gcode.ts";

type Block = Anthropic.Beta.BetaContentBlockParam;

const AnalysisSchema = z.object({
  outcome: z
    .enum(["failure_visible", "failure_suspected", "no_failure_visible", "inconclusive"])
    .describe("Whether the frames show the print going wrong."),
  failure_type: z.enum([
    "spaghetti",
    "bed_adhesion_or_warping",
    "layer_shift",
    "under_extrusion_or_clog",
    "nozzle_blob",
    "support_failure",
    "part_knocked_loose",
    "filament_feed_or_runout",
    "surface_quality",
    "other",
    "none",
  ]),
  headline: z.string().describe("One plain sentence, under 15 words, stating what happened."),
  summary: z.string().describe("Two to four sentences: what went wrong, where on the part, and when."),
  first_problem_frame: z
    .number()
    .int()
    .nullable()
    .describe("Frame number of the earliest provided frame where the problem is visible, or null."),
  confidence: z.enum(["low", "medium", "high"]),
  likely_causes: z
    .array(
      z.object({
        cause: z.string(),
        likelihood: z.enum(["low", "medium", "high"]),
        evidence: z.string().describe("What in the frames, printer data or G-code points to this cause."),
      }),
    )
    .describe("Most likely first. Empty if nothing went wrong."),
  fixes: z.array(z.string()).describe("Concrete things to change before reprinting, most useful first."),
  timeline: z
    .array(z.object({ frame: z.number().int(), observation: z.string() }))
    .describe("Three to eight notable moments, in order, using provided frame numbers."),
  caveats: z.string().describe("What could not be determined from this evidence, or an empty string."),
});
export type Analysis = z.infer<typeof AnalysisSchema>;

const OnsetSchema = z.object({
  first_problem_frame: z.number().int().describe("Earliest provided frame where the problem is visible."),
  observation: z.string().describe("What is visible in that frame that is not in the one before."),
});

const SYSTEM = `You diagnose FDM 3D prints from a sequence of chamber-camera stills, for the person who owns the printer and wants to know why a print went wrong and what to change.

The stills are in chronological order, each labelled with its frame number. They come from a Bambu Lab printer's chamber camera: either one still per layer captured live (the toolhead may be anywhere in frame) or frames from the printer's timelapse video. You see a sample, weighted toward the end of the print, not every frame.

How to work:
- Compare frames against each other. A failure is a change: a corner that lifts, a part that moves or disappears, strands where there should be solid layers, a step in a wall, a blob growing on the nozzle, nothing new being added while the toolhead keeps moving.
- Find the earliest frame where the problem is visible. What happens after that is usually consequence, not cause.
- Tie every cause to evidence: what you see in which frame, what the printer reported, or what the G-code commanded. Rank causes by how well the evidence supports them.
- Use the printer data alongside the pictures. A print the user cancelled is still worth diagnosing: people usually cancel because they saw something wrong.
- Fixes should be specific to this failure and this machine: a slicer setting, a bed or filament preparation step, a hardware check. Skip generic checklists.

When the sliced G-code is provided you get the slicer's settings, a table describing every layer, sometimes the slicer's preview of the finished plate, and in a later pass the raw G-code around the layer in question. Use it to explain the pictures:
- The preview shows what the print should look like; differences from the frames are the failure.
- Look at what changes at or just before the layer where the problem appears: a feature starting (bridge, overhang, support, a first layer over sparse infill), a filament swap, a jump in speed, a change in fan or temperature, the footprint moving or shrinking to a small contact area.
- Judge the settings against the filament, plate and geometry actually in use. Name the exact setting and the value you would change it to.
- G-code is what the printer was told to do, not proof of what happened. Layer times are computed from commanded speeds and leave out acceleration and filament swaps.

Be straight about limits. A chamber camera cannot see inside the hotend, cannot measure filament moisture, and often cannot see the far side of a part. If the evidence does not show a failure, say so; do not invent one to match the print's status. Clogs, feed problems and firmware errors can end a print with nothing visibly wrong on the bed, and in that case the printer's error codes are the better evidence. Only refer to frame numbers you were actually shown.`;

/** Evenly spaced picks from [from, to], inclusive of both ends. */
function spread(from: number, to: number, count: number): number[] {
  if (to <= from) return [from];
  const n = Math.min(count, to - from + 1);
  if (n <= 1) return [to];
  return Array.from({ length: n }, (_, i) => Math.round(from + (i * (to - from)) / (n - 1)));
}

/** The whole print in broad strokes, plus a denser look at the final quarter where failures surface. */
export function pickFrames(total: number, budget = 32): number[] {
  if (total <= budget) return spread(1, total, total);
  const tailStart = Math.max(1, Math.floor(total * 0.75));
  const picks = new Set([...spread(1, total, Math.floor(budget * 0.45)), ...spread(tailStart, total, Math.ceil(budget * 0.55))]);
  return [...picks].sort((a, b) => a - b);
}

function frameBlocks(print: PrintRow, meta: Map<number, FrameMeta>, frames: number[], digest: GcodeDigest | null): Block[] {
  const blocks: Block[] = [];
  for (const n of frames) {
    const m = meta.get(n);
    let label = `Frame ${n} of ${print.frame_count}`;
    if (m?.layer) label += ` · ${m.layerApprox ? "about layer" : "layer"} ${m.layer}${print.total_layers ? ` of ${print.total_layers}` : ""}`;
    if (m?.nozzle) label += ` · nozzle ${m.nozzle}°C`;
    if (m?.nozzles?.length) label += ` · nozzles ${m.nozzles.map(([cur, target], i) => `#${i + 1} ${cur}°C (target ${target}°C)`).join(", ")}`;
    if (m?.bed) label += ` · bed ${m.bed}°C`;
    // Exact layers only: an estimated layer would pair the picture with the wrong G-code.
    if (digest && m?.layer && !m.layerApprox) {
      const doing = layerLabel(digest, m.layer);
      if (doing) label += ` · this layer prints: ${doing}`;
    }
    blocks.push({ type: "text", text: label });
    blocks.push({
      type: "image",
      source: { type: "base64", media_type: "image/jpeg", data: fs.readFileSync(framePath(print.id, n)).toString("base64") },
    });
  }
  return blocks;
}

function describePrint(print: PrintRow): string {
  const ctx = JSON.parse(print.context || "{}");
  const lines = [
    `Print job: ${print.name || "unnamed"}`,
    `Outcome reported: ${
      { finished: "finished normally", failed: "failed (printer stopped it or reported an error)", cancelled: "cancelled by the user", unknown: "unknown", printing: "still printing" }[print.status]
    }`,
    print.total_layers ? `Progress when it ended: layer ${print.layer} of ${print.total_layers} (${print.percent}%)` : "",
    `Frame source: ${
      { live: "one still per layer captured live from the chamber camera", timelapse: "the printer's timelapse video; layer numbers are estimates", upload: "a video the user uploaded" }[print.source]
    }`,
    ctx.print_error ? `Printer error code: ${ctx.print_error}` : "Printer error code: none",
    ctx.fail_reason ? `Printer fail reason: ${ctx.fail_reason}` : "",
    ctx.hms?.length ? `Active health (HMS) codes at the end: ${ctx.hms.join(", ")}` : "",
    ctx.nozzle_diameter ? `Nozzle: ${ctx.nozzle_diameter} mm${ctx.nozzle_type ? ` (${ctx.nozzle_type})` : ""}` : "",
    ctx.chamber_temp != null ? `Chamber temperature at the end: ${ctx.chamber_temp}°C` : "",
    ctx.printer_detection ? `Printer's own detection: ${JSON.stringify(ctx.printer_detection)}` : "",
  ];
  return lines.filter(Boolean).join("\n");
}

/** Everything that stays the same across passes; the last block is a cache breakpoint. */
function introBlocks(print: PrintRow, digest: GcodeDigest | null, fullSettings: boolean): Block[] {
  const blocks: Block[] = [{ type: "text", text: describePrint(print) }];
  if (digest) {
    blocks.push({
      type: "text",
      text:
        `Sliced G-code for this print: ${digest.name}, ${digest.layers.length} layers, from ${digest.slicer || "an unknown slicer"}.\n\n` +
        `## Slicer settings\n${settingsText(digest, fullSettings)}\n\n## Every layer\n${layerTable(digest)}`,
    });
    if (digest.hasPlateImage && fs.existsSync(platePath(print.id))) {
      blocks.push({ type: "text", text: "The slicer's preview of the plate as it should look when finished:" });
      blocks.push({ type: "image", source: { type: "base64", media_type: "image/png", data: fs.readFileSync(platePath(print.id)).toString("base64") } });
    }
  }
  const last = blocks[blocks.length - 1] as Anthropic.Beta.BetaTextBlockParam | Anthropic.Beta.BetaImageBlockParam;
  last.cache_control = { type: "ephemeral" };
  return blocks;
}

function makeClient(): Anthropic {
  const key = loadConfig().anthropicApiKey;
  return key ? new Anthropic({ apiKey: key }) : new Anthropic();
}

function friendlyError(e: unknown): string {
  if (e instanceof Anthropic.AuthenticationError) return "The Anthropic API key was rejected. Check it in Settings.";
  if (e instanceof Anthropic.RateLimitError) return "Rate limited by the Anthropic API. Try again in a minute.";
  if (e instanceof Anthropic.APIConnectionError) return "Could not reach the Anthropic API. Check the internet connection.";
  if (e instanceof Anthropic.APIError) return `Anthropic API error ${e.status ?? ""}: ${e.message}`;
  const msg = e instanceof Error ? e.message : String(e);
  return /api[_ ]?key|auth/i.test(msg) ? "No Anthropic API key is set. Add one in Settings." : msg;
}

async function ask<T>(client: Anthropic, model: string, schema: z.ZodType<T>, content: Block[]): Promise<T> {
  // Streamed because requests carrying raw G-code are large and can run for minutes.
  const res = await client.beta.messages
    .stream({
      model,
      max_tokens: 32000,
      system: SYSTEM,
      // If the primary model declines, let the API retry on its default fallback.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "high", format: betaZodOutputFormat(schema) },
      messages: [{ role: "user", content }],
    })
    .finalMessage();
  if (res.stop_reason === "refusal") throw new Error("The model declined to analyze this print.");
  if (res.stop_reason === "max_tokens" || !res.parsed_output) throw new Error("The model's answer was cut off or unreadable.");
  return res.parsed_output;
}

/** What the AI was given besides frames, recorded so the dashboard can say so. */
interface Inputs {
  gcode: boolean;
  raw_layers: [number, number] | null;
  raw_chars: number;
  note: string;
}

export async function analyzePrint(id: number): Promise<void> {
  const print = getPrint(id);
  if (!print) return;
  if (!print.frame_count) {
    updatePrint(id, { analysis_status: "error", analysis_error: "There are no frames to analyze for this print." });
    return;
  }
  const cfg = loadConfig();
  const model = cfg.model;
  updatePrint(id, { analysis_status: "running", analysis_error: "" });
  try {
    const client = makeClient();
    const meta = new Map(readMeta(id).map((m) => [m.n, m]));
    const digest = cfg.gcodeDetail === "off" ? null : readDigest(id);
    const intro = introBlocks(print, digest, cfg.gcodeDetail === "max");
    const inputs: Inputs = { gcode: Boolean(digest), raw_layers: null, raw_chars: 0, note: "" };
    const shown = pickFrames(print.frame_count);
    const seen = new Set(shown);

    let analysis = await ask(client, model, AnalysisSchema, [
      ...intro,
      { type: "text", text: "The camera frames follow in order." },
      ...frameBlocks(print, meta, shown, digest),
      { type: "text", text: "Diagnose this print." },
    ]);

    // The sample can skip many frames just before the problem appears; look at those to pin the onset.
    const first = analysis.first_problem_frame;
    const idx = first == null ? -1 : shown.indexOf(first);
    if (first != null && idx > 0 && first - shown[idx - 1] > 1) {
      const between = spread(shown[idx - 1], first, 14);
      try {
        const onset = await ask(client, model, OnsetSchema, [
          ...intro,
          {
            type: "text",
            text: `An earlier pass over a sparser sample found this problem: ${analysis.headline} It was visible by frame ${first} and not yet in frame ${shown[idx - 1]}. Here is every frame in between.`,
          },
          ...frameBlocks(print, meta, between, digest),
          { type: "text", text: "Which is the earliest of these frames where the problem is visible?" },
        ]);
        if (between.includes(onset.first_problem_frame)) {
          analysis.first_problem_frame = onset.first_problem_frame;
          if (!analysis.timeline.some((t) => t.frame === onset.first_problem_frame)) {
            analysis.timeline.push({ frame: onset.first_problem_frame, observation: onset.observation });
            analysis.timeline.sort((a, b) => a.frame - b.frame);
          }
          for (const n of between) seen.add(n);
        }
      } catch (e) {
        console.error(`print ${id}: onset refinement failed, keeping first-pass result:`, friendlyError(e));
      }
    }

    // Final pass: re-read the diagnosis against the raw G-code around the layer where it went wrong.
    let budget = digest ? RAW_GCODE_BUDGET[cfg.gcodeDetail] : 0;
    if (digest && budget > 0) {
      const onsetFrame = analysis.first_problem_frame;
      const onsetLayer = onsetFrame != null ? meta.get(onsetFrame) : undefined;
      const centre = onsetLayer?.layer ?? (print.layer || 1);
      const near = onsetFrame != null
        ? spread(Math.max(1, onsetFrame - 5), Math.min(print.frame_count, onsetFrame + 2), 8)
        : spread(Math.max(1, print.frame_count - 5), print.frame_count, 6);
      for (let attempt = 0; attempt < 2; attempt++) {
        const excerpt = rawExcerpt(id, digest, centre, budget);
        if (!excerpt) break;
        try {
          analysis = await ask(client, model, AnalysisSchema, [
            ...intro,
            { type: "text", text: `Diagnosis so far, from the camera frames and the per-layer table:\n${JSON.stringify(analysis, null, 2)}` },
            {
              type: "text",
              text: onsetFrame != null
                ? `The frames around the first sign of the problem (frame ${onsetFrame}${onsetLayer?.layer ? `, ${onsetLayer.layerApprox ? "about " : ""}layer ${onsetLayer.layer}` : ""}):`
                : "No first sign of a problem was identified. The last frames of the print:",
            },
            ...frameBlocks(print, meta, near, digest),
            {
              type: "text",
              text:
                `Raw G-code as sent to the printer for layers ${excerpt.layers[0]} to ${excerpt.layers[excerpt.layers.length - 1]}` +
                `${excerpt.includesStartup ? ", preceded by everything before layer 1" : ""}` +
                `${excerpt.cut ? " (the layer was too long to quote whole and is cut where marked)" : ""}:\n\n${excerpt.text}`,
            },
            {
              type: "text",
              text:
                "Give the final diagnosis. Read the raw G-code for what the printer was doing where the problem starts: the moves, speeds, temperatures, fan, retractions and filament swaps at that spot. " +
                "Confirm, sharpen or correct the diagnosis so far, cite specific G-code evidence where it bears on a cause, and keep the frame numbers already established unless these frames contradict them.",
            },
          ]);
          for (const n of near) seen.add(n);
          inputs.raw_layers = [excerpt.layers[0], excerpt.layers[excerpt.layers.length - 1]];
          inputs.raw_chars = excerpt.chars;
          break;
        } catch (e) {
          // Most likely too much text for one request: try once more with half as much.
          if (e instanceof Anthropic.BadRequestError && attempt === 0) {
            budget = Math.floor(budget / 2);
            continue;
          }
          inputs.note = `The raw G-code pass failed (${friendlyError(e)}), so this result uses the frames and per-layer table only.`;
          console.error(`print ${id}: raw G-code pass failed:`, friendlyError(e));
          break;
        }
      }
    }

    // Keep frame references inside the range that exists.
    const clamp = (n: number) => Math.min(Math.max(1, n), print.frame_count);
    if (analysis.first_problem_frame != null) analysis.first_problem_frame = clamp(analysis.first_problem_frame);
    for (const t of analysis.timeline) t.frame = clamp(t.frame);

    updatePrint(id, {
      analysis_status: "done",
      analysis: JSON.stringify(analysis),
      analysis_model: model,
      analyzed_at: Date.now(),
      ai_frames: JSON.stringify([...seen].sort((a, b) => a - b)),
      analysis_inputs: JSON.stringify(inputs),
    });
  } catch (e) {
    console.error(`print ${id}: analysis failed:`, e);
    updatePrint(id, { analysis_status: "error", analysis_error: friendlyError(e) });
  }
}
