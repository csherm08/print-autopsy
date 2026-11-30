import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { unzipSync } from "fflate";
import { printDir } from "./config.ts";

/**
 * The sliced G-code for a print: where it comes from, a per-layer digest of what it does, and the
 * text handed to the AI. The raw file is kept gzipped so sections can be quoted at analysis time.
 */

export interface LayerInfo {
  n: number;
  z: number | null;
  /** Layer height in mm. */
  h: number | null;
  /** Byte range of this layer in the raw file. */
  start: number;
  end: number;
  /** Seconds of motion at commanded speeds (ignores acceleration and filament swaps). */
  time: number;
  /** Extruded path length in mm, in total and per slicer feature. */
  ext: number;
  feat: Record<string, number>;
  /** Filament slots (1-based) that extrude in this layer, and how many swaps happen. */
  fil: number[];
  swaps: number;
  fan: number | null;
  temp: number | null;
  /** Slowest and fastest extruding speed, mm/s. */
  vmin: number | null;
  vmax: number | null;
  /** Extents of everything extruded: [minX, minY, maxX, maxY]. */
  bbox: [number, number, number, number] | null;
  retracts: number;
}

export interface GcodeDigest {
  name: string;
  /** How the file was found, in words for the user. */
  origin: string;
  slicer: string;
  header: Record<string, string>;
  settings: Record<string, string>;
  bytes: number;
  /** Byte range of everything before the first layer (start-up routine). */
  startup: [number, number];
  layers: LayerInfo[];
  hasPlateImage: boolean;
}

const rawPath = (id: number) => path.join(printDir(id), "print.gcode.gz");
const digestPath = (id: number) => path.join(printDir(id), "gcode.json");
export const platePath = (id: number) => path.join(printDir(id), "plate.png");

const round = (v: number, d = 1) => Math.round(v * 10 ** d) / 10 ** d;

/** Walk the file once, splitting it into layers and totting up what each one does. */
export function parseGcode(buf: Buffer, name: string, origin: string): GcodeDigest {
  const header: Record<string, string> = {};
  const settings: Record<string, string> = {};
  const layers: LayerInfo[] = [];
  let slicer = "";
  let block: "header" | "config" | "" = "";
  let layer: LayerInfo | null = null;
  let startupEnd = 0;
  let done = false;

  let x = 0, y = 0, f = 1800;
  let feature = "", filament = 0, fan: number | null = null, temp: number | null = null;
  let relativeE = true, lastE = 0, inWipe = false;
  let pendingZ: number | null = null, pendingH: number | null = null;
  const used = new Set<number>();

  const closeLayer = (at: number) => {
    if (!layer) return;
    layer.end = at;
    layer.fil = [...used].sort((a, b) => a - b);
    layer.fan = fan;
    layer.temp = temp;
    layer.time = Math.round(layer.time);
    layer.ext = Math.round(layer.ext);
    if (layer.h != null) layer.h = round(layer.h, 3);
    for (const k of Object.keys(layer.feat)) layer.feat[k] = Math.round(layer.feat[k]);
    if (layer.bbox) layer.bbox = layer.bbox.map((v) => round(v)) as LayerInfo["bbox"];
    if (layer.vmin != null) layer.vmin = Math.round(layer.vmin);
    if (layer.vmax != null) layer.vmax = Math.round(layer.vmax);
    layers.push(layer);
    layer = null;
  };

  let pos = 0;
  while (pos < buf.length) {
    let nl = buf.indexOf(10, pos);
    if (nl === -1) nl = buf.length;
    const lineStart = pos;
    pos = nl + 1;
    // Skip leading whitespace without allocating.
    let s = lineStart;
    while (s < nl && (buf[s] === 32 || buf[s] === 9)) s++;
    if (s >= nl) continue;
    const c0 = buf[s];

    if (c0 === 59 /* ; */) {
      const line = buf.toString("latin1", s, nl).trim();
      if (line === "; HEADER_BLOCK_START") block = "header";
      else if (line === "; CONFIG_BLOCK_START") block = "config";
      else if (line === "; HEADER_BLOCK_END" || line === "; CONFIG_BLOCK_END") block = "";
      else if (block === "header") {
        const m = /^; ?([^:]+?) ?: ?(.*)$/.exec(line);
        if (m) header[m[1].trim()] = m[2].trim();
        else if (!slicer) slicer = line.slice(1).trim();
      } else if (/^; ?(CHANGE_LAYER|LAYER_CHANGE)\b/.test(line)) {
        if (done) continue;
        if (!layers.length && !layer) startupEnd = lineStart;
        closeLayer(lineStart);
        used.clear();
        layer = { n: layers.length + 1, z: null, h: null, start: lineStart, end: lineStart, time: 0, ext: 0, feat: {}, fil: [], swaps: 0, fan: null, temp: null, vmin: null, vmax: null, bbox: null, retracts: 0 };
        pendingZ = pendingH = null;
      } else if (/^; ?MACHINE_END_GCODE_START/.test(line)) {
        closeLayer(lineStart);
        done = true;
      } else if (layer) {
        let m;
        if ((m = /^; ?(?:FEATURE|TYPE): ?(.+)$/.exec(line))) feature = m[1].trim();
        else if ((m = /^; ?Z(?:_HEIGHT)?: ?([\d.]+)/.exec(line))) { if (layer.z == null) layer.z = Number(m[1]); }
        else if ((m = /^; ?(?:LAYER_)?HEIGHT: ?([\d.]+)/.exec(line))) { if (layer.h == null) layer.h = Number(m[1]); }
        else if ((m = /^; ?layer num\/total_layer_count: ?(\d+)/.exec(line))) layer.n = Number(m[1]);
        else if (line === "; WIPE_START") { inWipe = true; layer.retracts++; }
        else if (line === "; WIPE_END") inWipe = false;
      } else {
        const m = /^; ([a-z][a-z0-9_]*) = (.*)$/.exec(line);
        if (m && (block === "config" || !done)) settings[m[1]] = m[2];
      }
      // Slicers that put settings at the end of the file (not in a marked block).
      if (done && block === "") {
        const m = /^; ([a-z][a-z0-9_]*) = (.*)$/.exec(line);
        if (m) settings[m[1]] = m[2];
      }
      continue;
    }
    if (done) continue;

    // Command lines: only the handful that matter are decoded.
    if (c0 === 71 /* G */) {
      const c1 = buf[s + 1], c2 = buf[s + 2];
      const isMove = (c1 >= 48 && c1 <= 51) && (c2 === 32 || c2 === undefined || s + 2 >= nl);
      if (!isMove) {
        if (c1 === 57) { // G90 / G91 / G92
          const line = buf.toString("latin1", s, Math.min(nl, s + 24));
          if (line.startsWith("G92")) { const m = /E(-?[\d.]+)/.exec(line); if (m) lastE = Number(m[1]); }
        }
        continue;
      }
      let line = buf.toString("latin1", s, nl);
      const sc = line.indexOf(";");
      if (sc !== -1) line = line.slice(0, sc);
      let nx = x, ny = y, e: number | null = null, ai = 0, aj = 0;
      const parts = line.split(" ");
      for (let i = 1; i < parts.length; i++) {
        const p = parts[i];
        if (!p) continue;
        const v = Number(p.slice(1));
        if (Number.isNaN(v)) continue;
        switch (p.charCodeAt(0)) {
          case 88: nx = v; break;
          case 89: ny = v; break;
          case 69: e = v; break;
          case 70: f = v; break;
          case 73: ai = v; break;
          case 74: aj = v; break;
        }
      }
      let dist = Math.hypot(nx - x, ny - y);
      if (c1 >= 50 && dist > 0) {
        // Arc: convert the chord to arc length.
        const r = Math.hypot(ai, aj);
        if (r > 0) dist = r * 2 * Math.asin(Math.min(1, dist / (2 * r)));
      }
      let de = 0;
      if (e != null) {
        de = relativeE ? e : e - lastE;
        lastE = e;
      }
      if (layer) {
        const v = f / 60;
        if (dist > 0 && v > 0) layer.time += dist / v;
        if (de > 0 && dist > 0) {
          layer.ext += dist;
          const key = feature || "Unlabelled";
          layer.feat[key] = (layer.feat[key] ?? 0) + dist;
          used.add(filament + 1);
          if (layer.vmin == null || v < layer.vmin) layer.vmin = v;
          if (layer.vmax == null || v > layer.vmax) layer.vmax = v;
          const b = layer.bbox ?? (layer.bbox = [nx, ny, nx, ny]);
          if (nx < b[0]) b[0] = nx; if (ny < b[1]) b[1] = ny;
          if (nx > b[2]) b[2] = nx; if (ny > b[3]) b[3] = ny;
        } else if (de < 0 && !inWipe && dist === 0) {
          layer.retracts++;
        }
      }
      x = nx; y = ny;
      continue;
    }
    if (c0 === 77 /* M */) {
      const c1 = buf[s + 1];
      if (c1 !== 49 && c1 !== 56) continue; // only M1xx and M8x are of interest
      const line = buf.toString("latin1", s, Math.min(nl, s + 40));
      let m;
      if (line.startsWith("M106 ") && !/P[2-9]/.test(line) && (m = /S([\d.]+)/.exec(line))) fan = Math.round((Number(m[1]) / 255) * 100);
      else if (line.startsWith("M107")) fan = 0;
      else if ((line.startsWith("M104 ") || line.startsWith("M109 ")) && (m = /S(\d+)/.exec(line))) { if (Number(m[1]) > 0) temp = Number(m[1]); }
      else if (line.startsWith("M83")) relativeE = true;
      else if (line.startsWith("M82")) relativeE = false;
      continue;
    }
    if (c0 === 84 /* T */) {
      const m = /^T(\d+)(?:\s|$)/.exec(buf.toString("latin1", s, Math.min(nl, s + 12)));
      // Large T numbers are firmware macros, not filament slots.
      if (m && Number(m[1]) < 64 && Number(m[1]) !== filament) {
        filament = Number(m[1]);
        if (layer) layer.swaps++;
      }
    }
  }
  closeLayer(buf.length);
  if (!layers.length) throw new Error("No layers found. Is this a sliced G-code file?");
  return { name, origin, slicer, header, settings, bytes: buf.length, startup: [0, startupEnd], layers, hasPlateImage: false };
}

/* ---------- storing and loading ---------- */

function store(id: number, gcode: Buffer, digest: GcodeDigest, plate: Uint8Array | null): GcodeDigest {
  fs.mkdirSync(printDir(id), { recursive: true });
  fs.writeFileSync(rawPath(id), zlib.gzipSync(gcode, { level: 6 }));
  if (plate) fs.writeFileSync(platePath(id), plate);
  else fs.rmSync(platePath(id), { force: true });
  digest.hasPlateImage = Boolean(plate);
  fs.writeFileSync(digestPath(id), JSON.stringify(digest));
  return digest;
}

/** Pull the G-code and preview image for one plate out of a Bambu/Orca .3mf print package. */
function fromThreeMf(file: Buffer, plate: number | null): { gcode: Buffer; plate: Uint8Array | null } {
  const files = unzipSync(new Uint8Array(file), { filter: (f) => /^Metadata\/plate_\d+\.(gcode|png)$/.test(f.name) });
  const gcodes = Object.keys(files).filter((n) => n.endsWith(".gcode")).sort();
  if (!gcodes.length) throw new Error("That .3mf has no sliced G-code inside. Export it from the slicer after slicing.");
  const want = plate != null ? `Metadata/plate_${plate}.gcode` : "";
  const pick = gcodes.includes(want) ? want : gcodes[0];
  return { gcode: Buffer.from(files[pick]), plate: files[pick.replace(/\.gcode$/, ".png")] ?? null };
}

/** Attach a .gcode or .3mf the user picked by hand. */
export function attachUpload(id: number, file: Buffer, filename: string): GcodeDigest {
  const origin = `Attached by hand (${filename})`;
  if (/\.3mf$/i.test(filename)) {
    const { gcode, plate } = fromThreeMf(file, null);
    return store(id, gcode, parseGcode(gcode, filename, origin), plate);
  }
  return store(id, file, parseGcode(file, filename, origin), null);
}

/**
 * Bambu Studio and OrcaSlicer leave each sliced plate in a temp folder on the computer that sent
 * the print. Find the one for this print by its layer count, newest first.
 */
export function attachFromSlicer(id: number, totalLayers: number, plate: number | null): GcodeDigest | null {
  const found: { file: string; mtime: number; plateIdx: number }[] = [];
  for (const app of ["bamboo_model", "orcaslicer_model"]) {
    const root = path.join(os.tmpdir(), app);
    for (const day of safeList(root)) {
      for (const session of safeList(path.join(root, day))) {
        const dir = path.join(root, day, session, "Metadata");
        for (const f of safeList(dir)) {
          const m = /^\.\d+\.(\d+)\.gcode$/.exec(f);
          if (!m) continue;
          const file = path.join(dir, f);
          const st = fs.statSync(file);
          if (Date.now() - st.mtimeMs > 48 * 3600_000) continue;
          const head = Buffer.alloc(2048);
          const fd = fs.openSync(file, "r");
          fs.readSync(fd, head, 0, head.length, 0);
          fs.closeSync(fd);
          const layers = /total layer number: (\d+)/.exec(head.toString("latin1"));
          if (layers && Number(layers[1]) === totalLayers) found.push({ file, mtime: st.mtimeMs, plateIdx: Number(m[1]) + 1 });
        }
      }
    }
  }
  if (!found.length) return null;
  found.sort((a, b) => Number(b.plateIdx === plate) - Number(a.plateIdx === plate) || b.mtime - a.mtime);
  const best = found[0];
  const gcode = fs.readFileSync(best.file);
  const dir = path.dirname(best.file);
  let plateImg: Uint8Array | null = null;
  const loose = path.join(dir, `plate_${best.plateIdx}.png`);
  if (fs.existsSync(loose)) plateImg = fs.readFileSync(loose);
  const origin =
    `Found automatically in the slicer's temporary files on this computer, matched by layer count (${totalLayers})` +
    (found.length > 1 ? `. ${found.length} sliced files had that layer count; the most recent was used.` : "");
  return store(id, gcode, parseGcode(gcode, `plate_${best.plateIdx}.gcode`, origin), plateImg);
}

function safeList(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

export function readDigest(id: number): GcodeDigest | null {
  try {
    return JSON.parse(fs.readFileSync(digestPath(id), "utf8"));
  } catch {
    return null;
  }
}

export const hasGcode = (id: number) => fs.existsSync(digestPath(id));

/* ---------- text for the dashboard and the AI ---------- */

const first = (v: string | undefined) => (v ?? "").split(/[;,]/)[0].replace(/"/g, "").trim();

/** The few facts worth showing on the print's page. */
export function gcodeSummary(d: GcodeDigest) {
  const s = d.settings;
  const uniq = (v: string | undefined) => [...new Set((v ?? "").split(/[;,]/).map((x) => x.replace(/"/g, "").trim()).filter(Boolean))].join(", ");
  return {
    name: d.name,
    origin: d.origin,
    slicer: d.slicer,
    layers: d.layers.length,
    sizeMb: round(d.bytes / 1e6),
    estimatedTime: (d.header["model printing time"] ?? "").split(";")[0].trim(),
    filament: uniq(s.filament_settings_id) || uniq(s.filament_type),
    layerHeight: s.layer_height ?? "",
    nozzleTemp: uniq(s.nozzle_temperature),
    bedType: s.curr_bed_type ?? "",
    supports: s.enable_support === "1" ? `on (${s.support_type ?? "default"})` : s.enable_support === "0" ? "off" : "",
    infill: s.sparse_infill_density ?? "",
    walls: s.wall_loops ?? "",
    brim: s.brim_type ?? "",
    printer: first(s.printer_model),
    hasPlateImage: d.hasPlateImage,
  };
}

/** What a layer prints, for labelling a camera frame. */
export function layerLabel(d: GcodeDigest, n: number): string {
  const l = d.layers.find((x) => x.n === n);
  if (!l) return "";
  const feats = Object.entries(l.feat).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k]) => k);
  return `${feats.join(", ")}${l.swaps ? `; ${l.swaps} filament swap${l.swaps > 1 ? "s" : ""}` : ""}`;
}

/** Every slicer setting. Long embedded scripts are cut short unless `full`. */
export function settingsText(d: GcodeDigest, full: boolean): string {
  const lines = Object.entries(d.header).map(([k, v]) => `${k}: ${v}`);
  for (const [k, v] of Object.entries(d.settings)) {
    lines.push(`${k} = ${!full && v.length > 300 ? `${v.slice(0, 300)} [cut, ${v.length} characters]` : v}`);
  }
  return lines.join("\n");
}

/** One compact line per layer, for every layer in the print. */
export function layerTable(d: GcodeDigest): string {
  const rows = d.layers.map((l) => {
    const feats = Object.entries(l.feat).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(", ");
    return [
      `L${l.n}`,
      l.z != null ? `z${l.z}` : "",
      l.h != null ? `h${l.h}` : "",
      `${l.time}s`,
      `${l.ext}mm`,
      l.vmin != null ? `${l.vmin}-${l.vmax}mm/s` : "",
      l.fan != null ? `fan${l.fan}%` : "",
      l.temp != null ? `${l.temp}C` : "",
      `fil ${l.fil.join("+") || "-"}${l.swaps ? ` (${l.swaps} swaps)` : ""}`,
      l.retracts ? `${l.retracts} retr` : "",
      l.bbox ? `xy ${l.bbox[0]},${l.bbox[1]}..${l.bbox[2]},${l.bbox[3]}` : "",
      `| ${feats}`,
    ].filter(Boolean).join(" ");
  });
  return (
    "Columns: layer, z height (mm), layer height, motion time at commanded speeds (excludes acceleration and filament swaps), " +
    "extruded path length, extruding speed range, part fan, nozzle setpoint, filament slots used, retractions, XY extents of extrusion, " +
    "then extruded path length per slicer feature (mm).\n" + rows.join("\n")
  );
}

// The most recently opened raw file, kept inflated so stepping through layers stays quick.
let inflated: { id: number; mtime: number; buf: Buffer } | null = null;

function rawBuffer(id: number): Buffer | null {
  let mtime: number;
  try {
    mtime = fs.statSync(rawPath(id)).mtimeMs;
  } catch {
    return null;
  }
  if (!inflated || inflated.id !== id || inflated.mtime !== mtime) {
    inflated = { id, mtime, buf: zlib.gunzipSync(fs.readFileSync(rawPath(id))) };
  }
  return inflated.buf;
}

const tidy = (raw: Buffer, from: number, to: number) =>
  raw.toString("latin1", from, to).replace(/^[ \t]+/gm, "").replace(/\n{2,}/g, "\n").trim();

/** One layer's raw G-code with its digest line, for showing next to a camera frame. */
export function layerDetail(id: number, d: GcodeDigest, n: number) {
  const i = d.layers.findIndex((l) => l.n === n);
  const raw = rawBuffer(id);
  if (i === -1 || !raw) return null;
  const { start, end, ...info } = d.layers[i];
  return {
    ...info,
    prev: d.layers[i - 1]?.n ?? null,
    next: d.layers[i + 1]?.n ?? null,
    totalLayers: d.layers.length,
    text: tidy(raw, start, end),
  };
}

export interface RawExcerpt {
  text: string;
  /** Layers quoted, lowest to highest. */
  layers: number[];
  includesStartup: boolean;
  chars: number;
  /** True when the centre layer alone did not fit and was cut. */
  cut: boolean;
}

/**
 * Quote the raw G-code around one layer, as many neighbouring layers as fit in `budget` characters.
 * Layers are taken outward from the centre: n, n-1, n+1, n-2, ...
 */
export function rawExcerpt(id: number, d: GcodeDigest, centre: number, budget: number): RawExcerpt | null {
  const raw = budget > 0 ? rawBuffer(id) : null;
  if (!raw) return null;
  const idx = Math.max(0, d.layers.findIndex((l) => l.n >= centre));
  const order: number[] = [idx];
  for (let step = 1; step < d.layers.length; step++) {
    if (idx - step >= 0) order.push(idx - step);
    if (idx + step < d.layers.length) order.push(idx + step);
  }
  const picked = new Map<number, string>();
  let used = 0, cut = false;
  for (const i of order) {
    const l = d.layers[i];
    let text = tidy(raw, l.start, l.end);
    if (used + text.length > budget) {
      if (picked.size) break;
      text = `${text.slice(0, budget)}\n; [layer cut here to fit]`;
      cut = true;
    }
    picked.set(i, text);
    used += text.length;
    if (cut) break;
  }
  // Start-up matters when the failure is at the very beginning.
  let startup = "";
  if (picked.has(0) && !cut) {
    const s = tidy(raw, d.startup[0], d.startup[1]);
    if (used + s.length <= budget) { startup = s; used += s.length; }
  }
  const idxs = [...picked.keys()].sort((a, b) => a - b);
  const parts = idxs.map((i) => `;;;;;;;; LAYER ${d.layers[i].n} ;;;;;;;;\n${picked.get(i)}`);
  if (startup) parts.unshift(`;;;;;;;; BEFORE LAYER 1 (header, settings, start-up routine) ;;;;;;;;\n${startup}`);
  return { text: parts.join("\n"), layers: idxs.map((i) => d.layers[i].n), includesStartup: Boolean(startup), chars: used, cut };
}
