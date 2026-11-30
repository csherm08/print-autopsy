import { Client } from "basic-ftp";
import { loadConfig } from "./config.ts";

/**
 * Fallback frame source: the printer's own timelapse videos, read over its LAN FTPS server.
 * Only has anything to offer when a storage device is attached to the printer and timelapse
 * was switched on for the print.
 */

export interface RemoteVideo {
  path: string;
  name: string;
  size: number;
}

const VIDEO = /\.(mp4|avi|mov|mkv)$/i;

async function withClient<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const cfg = loadConfig();
  const client = new Client(20_000);
  try {
    await client.access({
      host: cfg.printerIp,
      port: 990,
      user: "bblp",
      password: cfg.accessCode,
      secure: "implicit",
      // The printer presents a self-signed certificate.
      secureOptions: { rejectUnauthorized: false },
    });
    return await fn(client);
  } finally {
    client.close();
  }
}

/** Every video under a timelapse folder (searched two levels deep, since models differ on layout). */
export function listTimelapses(): Promise<RemoteVideo[]> {
  return withClient(async (c) => {
    const found: RemoteVideo[] = [];
    const walk = async (dir: string, depth: number, inTimelapse: boolean) => {
      let entries;
      try {
        entries = await c.list(dir);
      } catch {
        return;
      }
      for (const e of entries) {
        const full = `${dir === "/" ? "" : dir}/${e.name}`;
        if (e.isDirectory) {
          const tl = /timelapse/i.test(e.name);
          if (depth < 2 && (tl || inTimelapse || depth === 0) && !/thumb/i.test(e.name)) {
            await walk(full, depth + 1, inTimelapse || tl);
          }
        } else if (inTimelapse && VIDEO.test(e.name)) {
          found.push({ path: full, name: e.name, size: e.size });
        }
      }
    };
    await walk("/", 0, false);
    return found;
  });
}

export function downloadVideo(remotePath: string, dest: string): Promise<void> {
  return withClient(async (c) => {
    await c.downloadTo(dest, remotePath);
  });
}
