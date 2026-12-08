/**
 * Rescue before delete, and retention of the rescue bundles.
 *
 * rescueScript (cloudinit.ts) runs on the machine and writes one git bundle per
 * repo in /work that holds something the drone does not have (see there for
 * how "new" is decided). The bundles are streamed to the host over SSH and
 * stored as `<socketDir>/<drone>/rescue/<machine>-<folder>-<ts>.bundle`
 * (in the drone: /var/run/hatchery-sockets/rescue/), owned by the owner of
 * `<socketDir>/<drone>` so the drone user can read and delete them (the creds
 * container runs as root). Restore in the repo the work was pushed from:
 *   git fetch <bundle> 'refs/heads/*:refs/remotes/rescue/*'
 */
import { chownSync, closeSync, mkdirSync, openSync, readdirSync, readSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { rescueScript } from "./cloudinit.ts";
import { makeRedactor, stamp, type ComputeDeps } from "./service.ts";
import type { ComputeConfig, MachineRecord } from "./types.ts";
import { msg } from "../zerg.ts";

const BUNDLE_LINE_RE = /^bundle (\S+) (.+)$/;
const DAY_MS = 24 * 3_600_000;

/** Folder name as it may appear in a file name. */
export function safeLabel(label: string): string {
  const s = label.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^[.-]/, "_").slice(0, 64);
  return s || "_";
}

/** Gives `path` the uid/gid of `<socketDir>/<drone>` (best effort: needs root, which creds has). */
function chownLikeDroneDir(socketDir: string, drone: string, path: string): void {
  try {
    const owner = statSync(join(socketDir, drone));
    const cur = statSync(path);
    if (cur.uid !== owner.uid || cur.gid !== owner.gid) chownSync(path, owner.uid, owner.gid);
  } catch {
    // Not root (tests, a dev run): the files stay with the service's user.
  }
}

/** `<socketDir>/<drone>/rescue`, created if needed and owned like the drone's socket dir. */
export function rescueDir(socketDir: string, drone: string): string {
  const d = join(socketDir, drone, "rescue");
  mkdirSync(d, { recursive: true });
  chownLikeDroneDir(socketDir, drone, d);
  return d;
}

function isBundle(path: string): boolean {
  const buf = Buffer.alloc(16);
  const fd = openSync(path, "r");
  try {
    const n = readSync(fd, buf, 0, 16, 0);
    return /^# v[23] git bundle/.test(buf.subarray(0, n).toString("utf8"));
  } finally {
    closeSync(fd);
  }
}

/**
 * Rescues the machine's /work into bundles on the host. Returns their paths
 * ([] if unreachable, not ready, or nothing new). Never throws.
 */
export async function rescueMachine(
  deps: ComputeDeps,
  rec: MachineRecord,
  now: Date,
  log: (l: string) => void,
  opts: { connectTimeoutSec?: number; timeoutSec?: number } = {},
): Promise<string[]> {
  if (!rec.ip || !rec.readyAt) return [];
  const redact = makeRedactor(deps.cfg);
  const ts = stamp(now);
  let lines: string[];
  try {
    const r = await deps.ssh.sshExec({
      host: rec.ip,
      keyPath: rec.keyPath,
      command: rescueScript(ts),
      connectTimeoutSec: opts.connectTimeoutSec,
      timeoutSec: opts.timeoutSec ?? 300,
    });
    if (r.exitCode !== 0) throw new Error(`exit ${r.exitCode}: ${r.stderr.trim().slice(-300)}`);
    lines = r.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  } catch (err) {
    log(`[compute] rescue skipped for ${rec.name}: ${redact(err instanceof Error ? err.message : String(err))}`);
    return [];
  }
  const out: string[] = [];
  const used = new Set<string>();
  for (const line of lines) {
    const m = line.match(BUNDLE_LINE_RE);
    if (!m) continue;
    const [, remotePath, label] = m;
    // The path comes from the machine (normally RESCUE_OUT_DIR/<n>.bundle); whatever it
    // names, we only read it from that machine, and the local name is ours.
    let base = `${rec.name}-${safeLabel(label)}-${ts}`;
    for (let i = 2; used.has(base); i++) base = `${rec.name}-${safeLabel(label)}-${i}-${ts}`;
    used.add(base);
    try {
      const dir = rescueDir(deps.socketDir, rec.drone);
      const local = join(dir, `${base}.bundle`);
      await deps.ssh.sshDownload({
        host: rec.ip,
        keyPath: rec.keyPath,
        remotePath,
        localPath: local,
        connectTimeoutSec: opts.connectTimeoutSec,
        timeoutSec: opts.timeoutSec ?? 300,
      });
      if (!isBundle(local)) {
        rmSync(local, { force: true });
        throw new Error("downloaded file is not a git bundle");
      }
      chownLikeDroneDir(deps.socketDir, rec.drone, local);
      out.push(local);
      log(`${msg.workerRescued} [${rec.drone}] ${rec.name} ${label} -> ${local}`);
    } catch (err) {
      log(`[compute] rescue of ${rec.name} ${label} failed: ${redact(err instanceof Error ? err.message : String(err))}`);
    }
  }
  if (out.length) {
    try {
      deps.ledger.modifyMachine(rec.id, (m) => {
        m.rescued = [...(m.rescued ?? []), ...out];
      });
    } catch {}
  }
  return out;
}

/**
 * Deletes rescue bundles older than rescueRetentionDays, then, per drone, the
 * oldest ones until the drone's bundles fit rescueMaxMbPerDrone. Returns the
 * deleted paths. Only `*.bundle` files directly in `<socketDir>/<drone>/rescue/`.
 */
export function pruneRescue(
  socketDir: string,
  cfg: Pick<ComputeConfig, "rescueRetentionDays" | "rescueMaxMbPerDrone">,
  now: Date,
  log: (l: string) => void = () => {},
): string[] {
  const removed: string[] = [];
  let drones: string[];
  try {
    drones = readdirSync(socketDir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith("_")).map((d) => d.name);
  } catch {
    return removed;
  }
  const maxAge = cfg.rescueRetentionDays * DAY_MS;
  const cap = cfg.rescueMaxMbPerDrone * 1024 * 1024;
  for (const drone of drones) {
    const dir = join(socketDir, drone, "rescue");
    let files: { path: string; mtime: number; size: number }[];
    try {
      files = readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith(".bundle"))
        .map((e) => {
          const p = join(dir, e.name);
          const st = statSync(p);
          return { path: p, mtime: st.mtimeMs, size: st.size };
        })
        .sort((a, b) => a.mtime - b.mtime);
    } catch {
      continue;
    }
    let total = files.reduce((s, f) => s + f.size, 0);
    for (const f of files) {
      if (now.getTime() - f.mtime <= maxAge && total <= cap) continue;
      try {
        rmSync(f.path, { force: true });
        removed.push(f.path);
        total -= f.size;
        log(`${msg.rescuePruned} [${drone}] ${f.path}`);
      } catch {}
    }
  }
  return removed;
}
