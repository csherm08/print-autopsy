import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import tls from "node:tls";
import mqtt, { type MqttClient } from "mqtt";
import { framePath, framesDir, loadConfig, saveConfig } from "./config.ts";
import { createPrint, printsWithStatus, updatePrint, type PrintStatus } from "./db.ts";
import { grabFrame, readMeta, writeMeta, type FrameMeta } from "./frames.ts";
import { listTimelapses } from "./ftp.ts";
import { attachFromSlicer, hasGcode } from "./gcode.ts";

/**
 * Watches the printer's local MQTT status feed. While a print runs it saves one camera still per
 * layer, and when the print ends it hands the record to `onPrintEnded`.
 */

const ACTIVE = new Set(["RUNNING", "PREPARE", "PAUSE", "SLICING"]);
/** print_error value the firmware reports when the user stops a print from the screen or app. */
const CANCELLED_BY_USER = 0x0300400c;
const MAX_FRAMES = 2000;

export interface EndedPrint {
  id: number;
  /** Timelapse files that already existed when the print started (null if unknown). */
  preexistingVideos: Set<string> | null;
}

export const live = {
  configured: false,
  connected: false,
  error: "",
  state: "",
  name: "",
  percent: 0,
  layer: 0,
  totalLayers: 0,
  remainingMin: 0,
  /** Printer has LAN liveview on, so frames can be captured. */
  liveview: false,
  timelapse: false,
  storage: false,
  capturingId: null as number | null,
  captureError: "",
};

interface Current {
  id: number;
  taskId: string;
  lastLayer: number;
  lastGrab: number;
  grabbing: boolean;
  frames: FrameMeta[];
  preexistingVideos: Set<string> | null;
  /** Whether the sliced G-code has been looked for (it is only worth one try). */
  gcodeTried: boolean;
}

let client: MqttClient | null = null;
let raw: Record<string, any> = {};
let current: Current | null = null;
let sawFirstStatus = false;
let onPrintEnded: (p: EndedPrint) => void = () => {};

export function setPrintEndedHandler(fn: (p: EndedPrint) => void): void {
  onPrintEnded = fn;
}

/** The printer's TLS certificate carries its serial number as the common name. */
export function fetchSerial(ip: string, timeoutMs = 4000): Promise<string | null> {
  return new Promise((resolve) => {
    const s = tls.connect({ host: ip, port: 8883, rejectUnauthorized: false, timeout: timeoutMs }, () => {
      const cn = s.getPeerCertificate()?.subject?.CN;
      s.destroy();
      resolve(typeof cn === "string" && cn ? cn : null);
    });
    s.on("error", () => resolve(null));
    s.on("timeout", () => {
      s.destroy();
      resolve(null);
    });
  });
}

/** Look for Bambu printers on the local /24 networks by probing the MQTT port. */
export async function scanForPrinters(): Promise<{ ip: string; serial: string }[]> {
  const bases = new Set<string>();
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === "IPv4" && !a.internal) bases.add(a.address.split(".").slice(0, 3).join("."));
    }
  }
  const open = (ip: string) =>
    new Promise<boolean>((resolve) => {
      const s = net.connect({ host: ip, port: 8883, timeout: 500 });
      const done = (ok: boolean) => {
        s.destroy();
        resolve(ok);
      };
      s.on("connect", () => done(true));
      s.on("error", () => done(false));
      s.on("timeout", () => done(false));
    });
  const hits: { ip: string; serial: string }[] = [];
  for (const base of bases) {
    const ips = Array.from({ length: 254 }, (_, i) => `${base}.${i + 1}`);
    const results = await Promise.all(ips.map(async (ip) => ((await open(ip)) ? ip : null)));
    for (const ip of results) {
      if (!ip) continue;
      const serial = await fetchSerial(ip);
      if (serial) hits.push({ ip, serial });
    }
  }
  return hits;
}

export async function startPrinter(): Promise<void> {
  stopPrinter();
  let cfg = loadConfig();
  live.configured = Boolean(cfg.printerIp && cfg.accessCode);
  if (!live.configured) return;

  if (!cfg.serial) {
    const serial = await fetchSerial(cfg.printerIp);
    if (!serial) {
      live.error = `Could not reach a printer at ${cfg.printerIp}`;
      setTimeout(() => !client && void startPrinter(), 30_000).unref();
      return;
    }
    cfg = saveConfig({ serial });
  }

  const c = mqtt.connect(`mqtts://${cfg.printerIp}:8883`, {
    username: "bblp",
    password: cfg.accessCode,
    // The printer presents a self-signed certificate.
    rejectUnauthorized: false,
    connectTimeout: 10_000,
    reconnectPeriod: 15_000,
  });
  client = c;
  c.on("connect", () => {
    live.connected = true;
    live.error = "";
    c.subscribe(`device/${cfg.serial}/report`);
    // Ask for a full status snapshot; some models otherwise only send changes.
    c.publish(`device/${cfg.serial}/request`, JSON.stringify({ pushing: { sequence_id: "0", command: "pushall" } }));
  });
  c.on("close", () => (live.connected = false));
  c.on("error", (e) => {
    live.error = /not authorized|bad user/i.test(e.message)
      ? "The printer rejected the access code"
      : `Printer connection: ${e.message}`;
  });
  c.on("message", (_topic, payload) => {
    try {
      const msg = JSON.parse(payload.toString());
      if (msg.print && typeof msg.print === "object") void ingestStatus(msg.print);
    } catch (e) {
      console.error("printer status handling failed:", e);
    }
  });
}

export function stopPrinter(): void {
  client?.end(true);
  client = null;
  live.connected = false;
  raw = {};
  sawFirstStatus = false;
}

/** Apply one status report from the printer. */
export function ingestStatus(print: Record<string, any>): Promise<void> {
  merge(raw, print);
  return onStatus();
}

/** Status updates can be partial, so fold them into the last known state. */
function merge(target: Record<string, any>, src: Record<string, any>): void {
  for (const [k, v] of Object.entries(src)) {
    if (v && typeof v === "object" && !Array.isArray(v) && target[k] && typeof target[k] === "object" && !Array.isArray(target[k])) {
      merge(target[k], v);
    } else {
      target[k] = v;
    }
  }
}

function streamUrl(): string | null {
  // Lets a different camera (or any ffmpeg-readable source) stand in for the printer's own.
  if (process.env.AUTOPSY_STREAM_URL) return process.env.AUTOPSY_STREAM_URL;
  const u = raw.ipcam?.rtsp_url;
  if (typeof u !== "string" || !u.startsWith("rtsp")) return null;
  try {
    const url = new URL(u);
    url.username = "bblp";
    url.password = loadConfig().accessCode;
    return url.toString();
  } catch {
    return null;
  }
}

/** H2-series temperatures arrive packed: current in the low 16 bits, target in the high 16. */
const unpackTemp = (v: unknown) => (typeof v === "number" ? v & 0xffff : null);

function temps() {
  const bed = typeof raw.bed_temper === "number" ? Math.round(raw.bed_temper) : unpackTemp(raw.device?.bed?.info?.temp);
  const info = raw.device?.extruder?.info;
  if (Array.isArray(info) && info.length > 1) {
    // The top-level nozzle reading follows one nozzle, which is often the idle one cooling down.
    const nozzles = info
      .filter((e: any) => typeof e.temp === "number")
      .map((e: any): [number, number] => [e.temp & 0xffff, e.temp >>> 16]);
    return { nozzles, bed };
  }
  return { nozzle: typeof raw.nozzle_temper === "number" ? Math.round(raw.nozzle_temper) : null, bed };
}

const hex = (n: number) => (n >>> 0).toString(16).toUpperCase().padStart(8, "0");

/** Printer-reported facts worth showing next to the frames and giving to the AI. */
function snapshotContext() {
  const hms = Array.isArray(raw.hms)
    ? raw.hms.map((h: any) => {
        const s = hex(Number(h.attr)) + hex(Number(h.code));
        return `HMS_${s.slice(0, 4)}_${s.slice(4, 8)}_${s.slice(8, 12)}_${s.slice(12, 16)}`;
      })
    : [];
  const extruders = Array.isArray(raw.device?.extruder?.info)
    ? raw.device.extruder.info.map((e: any) => ({ id: e.id, temp: unpackTemp(e.temp), target: typeof e.temp === "number" ? e.temp >>> 16 : null }))
    : [];
  return {
    print_error: raw.print_error ? hex(Number(raw.print_error)).replace(/(.{4})/, "$1_") : "",
    fail_reason: raw.fail_reason && raw.fail_reason !== "0" ? String(raw.fail_reason) : "",
    hms,
    nozzle_diameter: raw.nozzle_diameter ?? null,
    nozzle_type: raw.nozzle_type ?? null,
    speed_level: raw.spd_lvl ?? null,
    chamber_temp: raw.device?.ctc?.info?.temp ?? null,
    extruders,
    ...temps(),
    printer_detection: raw.xcam
      ? { spaghetti: raw.xcam.spaghetti_detector, first_layer: raw.xcam.first_layer_inspector, halts_print: raw.xcam.print_halt }
      : null,
  };
}

async function onStatus(): Promise<void> {
  const st = String(raw.gcode_state ?? "");
  const active = ACTIVE.has(st);
  const taskId = String(raw.subtask_id ?? raw.task_id ?? "");

  live.state = st;
  live.name = active ? String(raw.subtask_name ?? "") : "";
  live.percent = Number(raw.mc_percent) || 0;
  live.layer = Number(raw.layer_num) || 0;
  live.totalLayers = Number(raw.total_layer_num) || 0;
  live.remainingMin = Number(raw.mc_remaining_time) || 0;
  live.liveview = streamUrl() !== null;
  live.timelapse = raw.ipcam?.timelapse === "enable";
  live.storage = raw.sdcard === true;

  if (!sawFirstStatus) {
    sawFirstStatus = true;
    // Anything still marked as printing from a previous run either resumes below or is over.
    for (const p of printsWithStatus("printing")) {
      if (active && taskId && p.task_id === taskId) {
        current = { id: p.id, taskId, lastLayer: p.layer, lastGrab: 0, grabbing: false, frames: readMeta(p.id), preexistingVideos: null, gcodeTried: hasGcode(p.id) };
      } else {
        updatePrint(p.id, {
          status: "unknown",
          ended_at: Date.now(),
          stage: p.frame_count ? "ready" : "no_frames",
          stage_note: "The watcher was not running when this print ended, so its outcome is unknown.",
        });
      }
    }
  }

  if (active) {
    if (current && taskId && current.taskId && taskId !== current.taskId) await endPrint("unknown");
    if (!current) await beginPrint(taskId);
    attachGcode();
    maybeGrab();
  } else if (current && st) {
    const status: PrintStatus =
      st === "FINISH" ? "finished" : Number(raw.print_error) === CANCELLED_BY_USER ? "cancelled" : "failed";
    await endPrint(status);
  }
  live.capturingId = current?.id ?? null;
}

async function beginPrint(taskId: string): Promise<void> {
  const id = createPrint({
    name: String(raw.subtask_name ?? "") || "Untitled print",
    source: "live",
    status: "printing",
    task_id: taskId,
    started_at: Date.now(),
    total_layers: Number(raw.total_layer_num) || 0,
    stage: "capturing",
  });
  fs.mkdirSync(framesDir(id), { recursive: true });
  const cur: Current = { id, taskId, lastLayer: 0, lastGrab: 0, grabbing: false, frames: [], preexistingVideos: null, gcodeTried: false };
  current = cur;
  live.captureError = "";
  if (raw.sdcard === true) {
    listTimelapses()
      .then((v) => (cur.preexistingVideos = new Set(v.map((x) => x.path))))
      .catch(() => {});
  }
}

/** Copy this print's sliced G-code from the slicer's temp files, once the layer count is known. */
function attachGcode(): void {
  const cur = current;
  const total = Number(raw.total_layer_num) || 0;
  if (!cur || cur.gcodeTried || !total) return;
  cur.gcodeTried = true;
  const plate = /plate_(\d+)\.gcode/.exec(String(raw.gcode_file ?? ""));
  // Deferred so a large file never delays handling of the status message itself.
  setImmediate(() => {
    try {
      attachFromSlicer(cur.id, total, plate ? Number(plate[1]) : null);
    } catch (e) {
      console.error(`print ${cur.id}: could not attach G-code:`, e);
    }
  });
}

function maybeGrab(): void {
  const cur = current;
  if (!cur || cur.grabbing || cur.frames.length >= MAX_FRAMES) return;
  const st = raw.gcode_state;
  if (st !== "RUNNING" && st !== "PAUSE") return;
  const url = streamUrl();
  if (!url) return;

  const layer = Number(raw.layer_num) || 0;
  const now = Date.now();
  const sinceLast = now - cur.lastGrab;
  // Very tall prints: halve the rate once there are plenty of frames.
  const layerStep = cur.frames.length > 800 ? 2 : 1;
  const newLayer = layer >= 1 && layer !== cur.lastLayer && layer % layerStep === 0;
  // Slow layers and pauses still get an occasional frame.
  const overdue = sinceLast > (st === "PAUSE" ? 10 * 60_000 : 2 * 60_000);
  if (!(newLayer || overdue) || sinceLast < 4000) return;
  void grab(cur, url, layer);
}

async function grab(cur: Current, url: string, layer: number): Promise<void> {
  cur.grabbing = true;
  cur.lastGrab = Date.now();
  cur.lastLayer = layer;
  const n = cur.frames.length + 1;
  try {
    await grabFrame(url, framePath(cur.id, n));
    cur.frames.push({ n, layer: layer >= 1 ? layer : null, t: Date.now(), ...temps() });
    writeMeta(cur.id, cur.frames);
    updatePrint(cur.id, {
      frame_count: n,
      layer,
      total_layers: Number(raw.total_layer_num) || 0,
      percent: Number(raw.mc_percent) || 0,
    });
    live.captureError = "";
  } catch (e) {
    live.captureError = e instanceof Error ? e.message : String(e);
  } finally {
    cur.grabbing = false;
  }
}

async function endPrint(status: PrintStatus): Promise<void> {
  const cur = current;
  if (!cur) return;
  current = null;
  const layer = Number(raw.layer_num) || cur.lastLayer;
  // One last look at the bed as the print was left.
  const url = streamUrl();
  if (url && !cur.grabbing && cur.frames.length < MAX_FRAMES) await grab(cur, url, layer);
  updatePrint(cur.id, {
    status,
    ended_at: Date.now(),
    layer,
    total_layers: Number(raw.total_layer_num) || 0,
    percent: Number(raw.mc_percent) || 0,
    error_code: Number(raw.print_error) || 0,
    context: JSON.stringify(snapshotContext()),
    frame_count: cur.frames.length,
  });
  onPrintEnded({ id: cur.id, preexistingVideos: cur.preexistingVideos });
}
