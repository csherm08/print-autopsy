import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { framePath, loadConfig, printDir, PRINTS_DIR, ROOT, saveConfig, type AnalyzeMode, type Config, type GcodeDetail } from "./config.ts";
import { createPrint, deletePrint, getPrint, listPrints, type PrintRow, type PrintStatus } from "./db.ts";
import { readMeta } from "./frames.ts";
import { attachUpload, gcodeSummary, layerDetail, platePath, readDigest } from "./gcode.ts";
import { handlePrintEnded, handleUpload, queueAnalysis } from "./pipeline.ts";
import { live, scanForPrinters, setPrintEndedHandler, startPrinter } from "./printer.ts";

const PORT = Number(process.env.PORT) || 4777;
// Local-only by default: there is no login, and the settings hold the printer's access code.
const HOST = process.env.HOST || "127.0.0.1";
const PUBLIC = path.join(ROOT, "public");
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
  ".png": "image/png",
};

const app = new Hono();

function sendFile(file: string, cache: string): Response {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return new Response("Not found", { status: 404 });
  return new Response(Readable.toWeb(fs.createReadStream(file)) as ReadableStream, {
    headers: {
      "content-type": TYPES[path.extname(file)] ?? "application/octet-stream",
      "content-length": String(fs.statSync(file).size),
      "cache-control": cache,
    },
  });
}

const hasApiKey = (cfg: Config) =>
  Boolean(cfg.anthropicApiKey || process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);

const parse = (s: string | null, fallback: unknown) => {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
};

function summary(p: PrintRow) {
  const a = parse(p.analysis, null) as { headline?: string; outcome?: string; failure_type?: string; first_problem_frame?: number | null } | null;
  return {
    id: p.id,
    name: p.name,
    source: p.source,
    status: p.status,
    started_at: p.started_at,
    ended_at: p.ended_at,
    layer: p.layer,
    total_layers: p.total_layers,
    percent: p.percent,
    frame_count: p.frame_count,
    stage: p.stage,
    stage_note: p.stage_note,
    analysis_status: p.analysis_status,
    analysis_error: p.analysis_error,
    headline: a?.headline ?? "",
    outcome: a?.outcome ?? "",
    failure_type: a?.failure_type ?? "",
    // Show the moment it went wrong when known, otherwise how it was left.
    thumb: p.frame_count ? (a?.first_problem_frame ?? p.frame_count) : 0,
  };
}

const idOf = (v: string) => (/^\d+$/.test(v) ? Number(v) : NaN);

app.get("/api/status", (c) => c.json({ ...live, hasApiKey: hasApiKey(loadConfig()) }));

app.get("/api/prints", (c) => c.json(listPrints().map(summary)));

app.get("/api/prints/:id", (c) => {
  const p = getPrint(idOf(c.req.param("id")));
  if (!p) return c.json({ error: "No such print" }, 404);
  return c.json({
    ...summary(p),
    error_code: p.error_code,
    context: parse(p.context, {}),
    analysis: parse(p.analysis, null),
    analysis_model: p.analysis_model,
    analyzed_at: p.analyzed_at,
    ai_frames: parse(p.ai_frames, []),
    analysis_inputs: parse(p.analysis_inputs, {}),
    frames: readMeta(p.id),
    gcode: ((d) => (d ? gcodeSummary(d) : null))(readDigest(p.id)),
  });
});

app.get("/api/prints/:id/gcode/layer/:n", (c) => {
  const id = idOf(c.req.param("id"));
  const digest = Number.isNaN(id) ? null : readDigest(id);
  const layer = digest ? layerDetail(id, digest, idOf(c.req.param("n"))) : null;
  return layer ? c.json(layer) : c.json({ error: "No G-code for that layer" }, 404);
});

app.post("/api/prints/:id/gcode", async (c) => {
  const p = getPrint(idOf(c.req.param("id")));
  if (!p) return c.json({ error: "No such print" }, 404);
  const file = (await c.req.parseBody()).file;
  if (!(file instanceof File) || !file.size) return c.json({ error: "Choose a .gcode or .3mf file" }, 400);
  if (!/\.(gcode|3mf)$/i.test(file.name)) return c.json({ error: "Attach a sliced .gcode file or a .3mf print package" }, 400);
  try {
    const digest = attachUpload(p.id, Buffer.from(await file.arrayBuffer()), file.name);
    return c.json(gcodeSummary(digest));
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
  }
});

app.post("/api/prints/:id/analyze", (c) => {
  const p = getPrint(idOf(c.req.param("id")));
  if (!p) return c.json({ error: "No such print" }, 404);
  if (!p.frame_count) return c.json({ error: "This print has no frames to analyze" }, 400);
  if (p.analysis_status === "queued" || p.analysis_status === "running") return c.json({ ok: true });
  queueAnalysis(p.id);
  return c.json({ ok: true });
});

app.delete("/api/prints/:id", (c) => {
  const p = getPrint(idOf(c.req.param("id")));
  if (!p) return c.json({ error: "No such print" }, 404);
  if (p.status === "printing") return c.json({ error: "This print is still being recorded" }, 400);
  deletePrint(p.id);
  fs.rmSync(printDir(p.id), { recursive: true, force: true });
  return c.json({ ok: true });
});

app.post("/api/upload", async (c) => {
  const body = await c.req.parseBody();
  const file = body.video;
  if (!(file instanceof File) || !file.size) return c.json({ error: "Choose a video file to upload" }, 400);
  const ext = path.extname(file.name).toLowerCase();
  if (![".mp4", ".avi", ".mov", ".mkv"].includes(ext)) return c.json({ error: "Upload an .mp4, .avi, .mov or .mkv video" }, 400);
  const status: PrintStatus = body.status === "finished" ? "finished" : "failed";
  const now = Date.now();
  const id = createPrint({
    name: (typeof body.name === "string" && body.name.trim()) || path.basename(file.name, ext),
    source: "upload",
    status,
    started_at: now,
    ended_at: now,
    stage: "extracting",
  });
  fs.mkdirSync(printDir(id), { recursive: true });
  const dest = path.join(printDir(id), `upload${ext}`);
  fs.writeFileSync(dest, Buffer.from(await file.arrayBuffer()));
  handleUpload(id, dest);
  return c.json({ id });
});

function publicSettings(cfg: Config) {
  return {
    printerIp: cfg.printerIp,
    serial: cfg.serial,
    hasAccessCode: Boolean(cfg.accessCode),
    hasApiKey: hasApiKey(cfg),
    apiKeyFromEnv: !cfg.anthropicApiKey && hasApiKey(cfg),
    analyzeMode: cfg.analyzeMode,
    model: cfg.model,
    gcodeDetail: cfg.gcodeDetail,
  };
}

app.get("/api/settings", (c) => c.json(publicSettings(loadConfig())));

app.put("/api/settings", async (c) => {
  const body = (await c.req.json()) as Record<string, unknown>;
  const before = loadConfig();
  const patch: Partial<Config> = {};
  const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string).trim() : undefined);
  const ip = str("printerIp");
  if (ip !== undefined) {
    if (ip && !/^[\w.-]+$/.test(ip)) return c.json({ error: "That does not look like an IP address" }, 400);
    patch.printerIp = ip;
    if (ip !== before.printerIp) patch.serial = "";
  }
  // Blank secrets mean "leave as is", so the form never has to echo them back.
  if (str("accessCode")) patch.accessCode = str("accessCode");
  if (str("anthropicApiKey")) patch.anthropicApiKey = str("anthropicApiKey");
  if (body.clearApiKey === true) patch.anthropicApiKey = "";
  if (["problems", "all", "manual"].includes(body.analyzeMode as string)) patch.analyzeMode = body.analyzeMode as AnalyzeMode;
  if (str("model")) patch.model = str("model");
  if (["off", "standard", "max"].includes(body.gcodeDetail as string)) patch.gcodeDetail = body.gcodeDetail as GcodeDetail;
  const after = saveConfig(patch);
  if (after.printerIp !== before.printerIp || after.accessCode !== before.accessCode) void startPrinter();
  return c.json(publicSettings(after));
});

app.post("/api/scan", async (c) => c.json(await scanForPrinters()));

app.get("/media/:id/:frame", (c) => {
  const id = idOf(c.req.param("id"));
  if (!Number.isNaN(id) && c.req.param("frame") === "plate.png") return sendFile(platePath(id), "private, max-age=3600");
  const m = /^(\d{1,6})\.jpg$/.exec(c.req.param("frame"));
  if (Number.isNaN(id) || !m) return new Response("Not found", { status: 404 });
  const file = framePath(id, Number(m[1]));
  // Frames never change once written.
  return file.startsWith(PRINTS_DIR) ? sendFile(file, "private, max-age=86400, immutable") : new Response("Not found", { status: 404 });
});

app.get("/*", (c) => {
  const rel = c.req.path === "/" ? "index.html" : c.req.path.slice(1);
  const file = path.resolve(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep)) return new Response("Not found", { status: 404 });
  return sendFile(file, "no-cache");
});

setPrintEndedHandler(handlePrintEnded);
void startPrinter();

serve({ fetch: app.fetch, port: PORT, hostname: HOST }, () => {
  console.log(`Print Autopsy is running at http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}`);
});
