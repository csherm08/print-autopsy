import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DATA_DIR } from "./config.ts";

export type PrintStatus = "printing" | "finished" | "failed" | "cancelled" | "unknown";
export type PrintSource = "live" | "timelapse" | "upload";
/** Where the frames are in their life: being captured, being fetched/extracted, usable, or absent. */
export type Stage = "capturing" | "fetching" | "extracting" | "ready" | "no_frames" | "error";
export type AnalysisStatus = "none" | "queued" | "running" | "done" | "error";

export interface PrintRow {
  id: number;
  name: string;
  source: PrintSource;
  status: PrintStatus;
  task_id: string;
  started_at: number;
  ended_at: number | null;
  layer: number;
  total_layers: number;
  percent: number;
  error_code: number;
  /** JSON: printer-reported details captured when the print ended. */
  context: string;
  frame_count: number;
  stage: Stage;
  stage_note: string;
  analysis_status: AnalysisStatus;
  /** JSON: the AI breakdown. */
  analysis: string | null;
  analysis_error: string;
  analysis_model: string;
  analyzed_at: number | null;
  /** JSON: frame numbers the AI was shown. */
  ai_frames: string;
  /** JSON: what else the AI was given (G-code digest, raw G-code range). */
  analysis_inputs: string;
}

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, "autopsy.db"));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS prints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL,
    status TEXT NOT NULL,
    task_id TEXT NOT NULL DEFAULT '',
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    layer INTEGER NOT NULL DEFAULT 0,
    total_layers INTEGER NOT NULL DEFAULT 0,
    percent INTEGER NOT NULL DEFAULT 0,
    error_code INTEGER NOT NULL DEFAULT 0,
    context TEXT NOT NULL DEFAULT '{}',
    frame_count INTEGER NOT NULL DEFAULT 0,
    stage TEXT NOT NULL DEFAULT 'ready',
    stage_note TEXT NOT NULL DEFAULT '',
    analysis_status TEXT NOT NULL DEFAULT 'none',
    analysis TEXT,
    analysis_error TEXT NOT NULL DEFAULT '',
    analysis_model TEXT NOT NULL DEFAULT '',
    analyzed_at INTEGER,
    ai_frames TEXT NOT NULL DEFAULT '[]'
  );
`);

// Columns added after the first release.
const columns = new Set((db.prepare("PRAGMA table_info(prints)").all() as { name: string }[]).map((c) => c.name));
if (!columns.has("analysis_inputs")) db.exec("ALTER TABLE prints ADD COLUMN analysis_inputs TEXT NOT NULL DEFAULT '{}'");

export function createPrint(fields: Partial<PrintRow> & Pick<PrintRow, "source" | "status" | "started_at">): number {
  const keys = Object.keys(fields);
  const stmt = db.prepare(
    `INSERT INTO prints (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`,
  );
  const res = stmt.run(...(Object.values(fields) as (string | number | null)[]));
  return Number(res.lastInsertRowid);
}

export function updatePrint(id: number, patch: Partial<Omit<PrintRow, "id">>): void {
  const keys = Object.keys(patch);
  if (!keys.length) return;
  db.prepare(`UPDATE prints SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`).run(
    ...(Object.values(patch) as (string | number | null)[]),
    id,
  );
}

export function getPrint(id: number): PrintRow | undefined {
  return db.prepare("SELECT * FROM prints WHERE id = ?").get(id) as PrintRow | undefined;
}

export function listPrints(): PrintRow[] {
  return db.prepare("SELECT * FROM prints ORDER BY started_at DESC, id DESC").all() as unknown as PrintRow[];
}

export function printsWithStatus(status: PrintStatus): PrintRow[] {
  return db.prepare("SELECT * FROM prints WHERE status = ?").all(status) as unknown as PrintRow[];
}

export function deletePrint(id: number): void {
  db.prepare("DELETE FROM prints WHERE id = ?").run(id);
}
