import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DATA_DIR = process.env.AUTOPSY_DATA_DIR
  ? path.resolve(process.env.AUTOPSY_DATA_DIR)
  : path.join(ROOT, "data");
export const PRINTS_DIR = path.join(DATA_DIR, "prints");
const CONFIG_PATH = path.join(DATA_DIR, "config.json");

export type AnalyzeMode = "problems" | "all" | "manual";
/** How much of the sliced G-code the AI is given. */
export type GcodeDetail = "off" | "standard" | "max";
/** Characters of raw G-code quoted around the failure, on top of the settings and per-layer digest. */
export const RAW_GCODE_BUDGET: Record<GcodeDetail, number> = { off: 0, standard: 400_000, max: 1_200_000 };

export interface Config {
  printerIp: string;
  serial: string;
  accessCode: string;
  anthropicApiKey: string;
  /** Which prints get an AI breakdown automatically. */
  analyzeMode: AnalyzeMode;
  model: string;
  gcodeDetail: GcodeDetail;
}

const DEFAULTS: Config = {
  printerIp: "",
  serial: "",
  accessCode: "",
  anthropicApiKey: "",
  analyzeMode: "problems",
  model: "claude-opus-5-5",
  gcodeDetail: "max",
};

export function loadConfig(): Config {
  try {
    return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveConfig(patch: Partial<Config>): Config {
  const next = { ...loadConfig(), ...patch };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  // Holds the printer access code and (optionally) an API key: owner-only.
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.chmodSync(CONFIG_PATH, 0o600);
  return next;
}

export const printDir = (id: number) => path.join(PRINTS_DIR, String(id));
export const framesDir = (id: number) => path.join(printDir(id), "frames");
export const frameName = (n: number) => `${String(n).padStart(5, "0")}.jpg`;
export const framePath = (id: number, n: number) => path.join(framesDir(id), frameName(n));
