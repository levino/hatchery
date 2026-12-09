#!/usr/bin/env -S node --experimental-strip-types

import { createServer } from "node:http";
import { mkdirSync, unlinkSync, chmodSync } from "node:fs";
import { join } from "node:path";
import Docker from "dockerode";
import { loadConfig } from "./config.ts";
import { LABEL_MANAGED, LABEL_DRONE, LABEL_REPO, listDrones, readRepoInfo, type Drone, writeRepoInfo, writeRepos, ensureForgejoBridge, type RepoInfo } from "./docker.ts";
import { TokenProvider } from "./creds/token.ts";
import { SocketManager } from "./creds/server.ts";
import { ProxyManager } from "./creds/proxy.ts";
import { msg } from "./zerg.ts";
import { loadComputeConfig } from "./compute/config.ts";
import { buildComputeService } from "./compute/build.ts";
import { ComputeSocketManager } from "./compute/socket.ts";
import { reap, type ReapReport } from "./compute/reaper.ts";
import { computeAdmin, handleComputeManagement } from "./compute/management.ts";
import { RequestError } from "./compute/types.ts";
import { JsonLineDecoder } from "./json-lines.ts";
import { IosCa, isDeviceEnabled, loadDevicesConfig, removeLegacyDeviceDirs } from "./devices/ios.ts";
import { DevicesSocketManager } from "./devices/socket.ts";
import { handleDevicesManagement, type DevicesAdmin } from "./devices/management.ts";

const config = loadConfig();

mkdirSync(config.socketDir, { recursive: true });

const tp = new TokenProvider(config);
const sm = new SocketManager(config.socketDir, tp);
const pm = new ProxyManager(config.socketDir);
const docker = new Docker();

// --- hatchery-compute (optional, docs/compute.mdx) ---
const computeCfg = loadComputeConfig(config.compute, process.env);
const compute = computeCfg?.enabled
  ? buildComputeService({
      cfg: computeCfg,
      socketDir: config.socketDir,
      runningDrones: async () => (await listDrones(docker)).filter((d) => d.state === "running").map((d) => d.name),
    })
  : null;
const cm = compute ? new ComputeSocketManager(config.socketDir, compute) : null;
if (computeCfg && !computeCfg.enabled) console.log(msg.computeDisabled);
if (compute) {
  console.log(`Compute enabled: host ${computeCfg!.hostId}, ${computeCfg!.location}`);
  // The worker firewall (Hetzner): ensured now, and again before a create if this fails.
  compute.deps.provider
    .prepare?.()
    .then((line) => console.log(`[compute] ${line}`))
    .catch((err) => console.error(`[compute] worker firewall: ${err instanceof Error ? err.message : String(err)} (create refuses until it works)`));
}

// --- devices.ios (optional, docs/devices.mdx): devices.sock for opted-in drones ---
// The per-drone VM keys of 1.16 are gone: delete what is left of them.
for (const d of removeLegacyDeviceDirs(config.socketDir)) console.log(`[devices.ios] removed the old per-drone key dir [${d}]`);
const iosCfg = loadDevicesConfig(config.devices, config.socketDir).ios;
const iosCa = iosCfg?.enabled ? new IosCa({ cfg: iosCfg, socketDir: config.socketDir }) : null;
const dm = iosCa ? new DevicesSocketManager({ socketDir: config.socketDir, ca: iosCa }) : null;
if (iosCa) {
  console.log(
    `devices.ios enabled: ssh certificates for ${iosCfg!.user}@${iosCfg!.host}:${iosCfg!.port}, ` +
      `valid ${iosCfg!.certValidityMin} min, ${iosCfg!.maxConnections} connections per drone`,
  );
  const problem = await iosCa.ensure();
  if (problem) console.error(`[devices.ios] ${problem}`);
}
/** devices.sock only for drones that opted in (hatchery devices enable <drone> ios). */
function ensureDevicesSocket(drone: string) {
  if (!dm) return;
  if (isDeviceEnabled(config.socketDir, drone, "ios")) dm.createSocket(drone);
  else dm.removeSocket(drone);
}
const devicesAdmin: DevicesAdmin = {
  socketDir: config.socketDir,
  sockets: dm,
  droneState: async (drone) => {
    const d = (await listDrones(docker)).find((x) => x.name === drone);
    return d ? (d.state === "running" ? "running" : "stopped") : null;
  },
};

let reaping = false;
/** One reap at a time, whether from the timer or from `hatchery compute reap`. */
async function reapLocked(opts: { dryRun?: boolean } = {}): Promise<ReapReport> {
  if (!compute) throw new Error("compute is not enabled");
  if (reaping) throw new RequestError("a reap is already running; try again in a minute", 409);
  reaping = true;
  try {
    return await reap(compute.deps, opts);
  } finally {
    reaping = false;
  }
}
async function reapOnce() {
  if (!compute || reaping) return;
  try {
    const report = await reapLocked();
    for (const a of report.actions) {
      if (a.error) console.error(`Reaper: ${a.name} (${a.rule}) not deleted: ${a.error}`);
    }
  } catch (err) {
    console.error(msg.reaperFailed, err instanceof Error ? err.message : String(err));
  }
}
const admin = compute ? computeAdmin(compute, reapLocked) : null;
function scheduleReaper(delayMs: number) {
  if (!compute) return;
  setTimeout(async () => {
    await reapOnce();
    scheduleReaper(computeCfg!.reapIntervalSec * 1000);
  }, delayMs).unref();
}

/** The proxy socket is only half the Forgejo path — the drone needs its
 *  socat bridge too, and that one does not survive a host reboot on its own.
 *  See ensureForgejoBridge(). */
function reviveBridge(droneName: string) {
  ensureForgejoBridge(docker, droneName)
    .then((started) => {
      if (started) console.log(`${msg.bridgeRevived} [${droneName}]`);
    })
    .catch((err) => {
      console.error(`Bridge failed [${droneName}]:`, err);
    });
}

// Recovery: recreate sockets/proxies for existing drones
async function recover() {
  console.log(msg.recovering);
  const drones = await listDrones(docker);
  for (const d of drones) {
    try {
      recoverDrone(d);
    } catch (err) {
      console.error(`Recovery failed [${d.name}]:`, err instanceof Error ? err.message : err);
    }
  }
}

function recoverDrone(d: Drone) {
  if (d.state === "running" && d.repo) {
    cm?.createSocket(d.name);
    ensureDevicesSocket(d.name);
    const info = readRepoInfo(config.socketDir, d.name);
    if (info && info.provider === "forgejo" && info.host) {
      const forgejoHost = config.forgejo[info.host];
      if (forgejoHost) {
        pm.createProxy(d.name, info.repos, forgejoHost, info.fakeToken);
        reviveBridge(d.name);
      }
      // Zusaetzlich GitHub: der Drone-Container bringt den Credential-Helper
      // laengst mit, ihm fehlte nur der Socket.
      if (info.github?.length) {
        sm.createSocket(d.name, info.github);
      }
    } else {
      const repos = info?.repos ?? parseRepos(d.repo);
      sm.createSocket(d.name, repos);
      writeRepos(config.socketDir, d.name, repos);
    }
  } else if (d.state !== "running") {
    // Stopped while the event stream was down (all three are no-ops otherwise).
    sm.removeSocket(d.name);
    pm.removeProxy(d.name);
    cm?.removeSocket(d.name);
    dm?.removeSocket(d.name);
  }
}

// Watch Docker events
/** A container started or stopped. Never throws: one bad event must not take the service down. */
function onDockerEvent(raw: unknown) {
  const event = raw as { Action?: string; Actor?: { Attributes?: Record<string, string> } } | null;
  const droneName = event?.Actor?.Attributes?.[LABEL_DRONE];
  if (!droneName || typeof event?.Action !== "string") return;
  try {
    if (event.Action === "start") {
      const repo = event.Actor!.Attributes![LABEL_REPO] ?? "";
      cm?.createSocket(droneName);
      ensureDevicesSocket(droneName);
      const info = readRepoInfo(config.socketDir, droneName);

      if (info && info.provider === "forgejo" && info.host) {
        const forgejoHost = config.forgejo[info.host];
        if (forgejoHost) {
          pm.createProxy(droneName, info.repos, forgejoHost, info.fakeToken);
          reviveBridge(droneName);
        }
        if (info.github?.length) {
          sm.createSocket(droneName, info.github);
        }
      } else {
        const repos = info?.repos ?? parseRepos(repo);
        sm.createSocket(droneName, repos);
        writeRepos(config.socketDir, droneName, repos);
      }
    } else if (event.Action === "stop" || event.Action === "die") {
      sm.removeSocket(droneName);
      pm.removeProxy(droneName);
      cm?.removeSocket(droneName);
      dm?.removeSocket(droneName);
    }
  } catch (err) {
    console.error(`Docker event ${event.Action} [${droneName}] not handled:`, err instanceof Error ? err.message : err);
  }
}

/**
 * Docker's /events is newline-delimited JSON, and one event can span several
 * `data` chunks (exec_create carries every label of the container, incl. the
 * multi-KB devcontainer.metadata). JsonLineDecoder buffers across chunks; a
 * malformed event is logged and skipped. When the stream ends or fails, it is
 * reopened (with backoff) and recover() catches up on what was missed.
 */
let eventRetryMs = 1000;
async function watchEvents(): Promise<void> {
  const stream = (await docker.getEvents({
    filters: {
      type: ["container"],
      label: [`${LABEL_MANAGED}=true`],
    },
  })) as NodeJS.ReadableStream;

  console.log("Watching Docker events...");

  const decoder = new JsonLineDecoder({
    onValue: (v) => {
      eventRetryMs = 1000;
      onDockerEvent(v);
    },
    onError: (err, line) => console.error(`Docker event skipped (${err.message}): ${line.slice(0, 120)}`),
  });
  let closed = false;
  const reopen = (why: string) => {
    if (closed) return;
    closed = true;
    try {
      decoder.end();
    } catch {}
    console.error(`Docker event stream ${why}; reconnecting in ${eventRetryMs / 1000}s`);
    const delay = eventRetryMs;
    eventRetryMs = Math.min(eventRetryMs * 2, 60_000);
    setTimeout(() => {
      watchEvents().then(
        // Catch up on starts/stops missed while the stream was down.
        () => recover().catch((err) => console.error("Recovery after reconnect failed:", err instanceof Error ? err.message : err)),
        (err) => {
          closed = false;
          reopen(`could not be reopened (${err instanceof Error ? err.message : err})`);
        },
      );
    }, delay);
  };
  stream.on("data", (chunk: Buffer) => decoder.push(chunk));
  stream.on("error", (err: Error) => reopen(`failed: ${err.message}`));
  stream.on("end", () => reopen("ended"));
  stream.on("close", () => reopen("closed"));
}

function parseRepos(repo: string): string[] {
  return repo
    .split(",")
    .map((r) => r.trim())
    .filter(Boolean);
}

// Management socket for the host CLI: runtime repo updates (/update) and
// compute administration (/compute/..., see src/compute/management.ts).
// Host-only: it lives in the socket dir root, never inside a drone's
// bind-mounted <drone>/ subdirectory.
function startManagementSocket() {
  const socketPath = join(config.socketDir, "_management.sock");
  try { unlinkSync(socketPath); } catch {}

  const server = createServer(async (req, res) => {
    if (await handleComputeManagement(admin, req, res)) return;
    if (await handleDevicesManagement(devicesAdmin, req, res)) return;
    if (req.method === "POST" && req.url === "/update") {
      let body = "";
      req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      req.on("end", () => {
        try {
          const { drone, repos, github } = JSON.parse(body);
          const hasRepos = Array.isArray(repos) && repos.length > 0;
          const hasGithub = Array.isArray(github);
          if (!drone || (!hasRepos && !hasGithub)) {
            res.writeHead(400);
            res.end("Invalid request: need drone and a non-empty repos or github array");
            return;
          }
          const info = readRepoInfo(config.socketDir, drone);
          if (info && info.provider === "forgejo" && info.host) {
            // Forgejo drones are gated by the proxy allowlist, not by a token
            // socket — and their repos.json carries host + fakeToken, which
            // writeRepos() would drop.
            const next: RepoInfo = { ...info };
            if (hasRepos) {
              pm.updateProxy(drone, repos);
              next.repos = repos;
            }
            if (hasGithub) {
              next.github = github;
              // createSocket ist idempotent, updateSocket zieht die Liste nach,
              // falls der Socket schon lief.
              if (github.length > 0) {
                sm.createSocket(drone, github);
                sm.updateSocket(drone, github);
              } else {
                sm.removeSocket(drone);
              }
            }
            writeRepoInfo(config.socketDir, drone, next);
          } else if (hasRepos) {
            sm.updateSocket(drone, repos);
            writeRepos(config.socketDir, drone, repos);
          }
          const shown = hasRepos ? repos : github;
          console.log(`${msg.repoUpdated} [${drone}] → ${shown.join(", ")}`);
          res.writeHead(200);
          res.end("OK");
        } catch (err) {
          res.writeHead(500);
          res.end(String(err));
        }
      });
    } else {
      res.writeHead(404);
      res.end("Not found");
    }
  });

  server.on("error", (err) => console.error("Management socket failed:", err.message));
  server.listen(socketPath, () => {
    chmodSync(socketPath, 0o666);
    console.log(`Management socket ready at ${socketPath}`);
  });

  return server;
}

// Graceful shutdown
let mgmtServer: ReturnType<typeof createServer>;

process.on("SIGINT", () => {
  console.log("Shutting down...");
  sm.shutdown();
  pm.shutdown();
  cm?.shutdown();
  dm?.shutdown();
  mgmtServer?.close();
  process.exit(0);
});
process.on("SIGTERM", () => {
  sm.shutdown();
  pm.shutdown();
  cm?.shutdown();
  dm?.shutdown();
  mgmtServer?.close();
  process.exit(0);
});

// Startup failures (bad config, no Docker) still crash loudly: the guards
// below are installed only once the service is up.
await recover();
mgmtServer = startManagementSocket();
await watchEvents();
scheduleReaper(30_000);
compute?.resumeBooting();

// From here on, one failing handler (an event, a request, a timer) must not
// take every drone's credentials down with it: log and keep serving.
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception (service keeps running):", err);
});
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection (service keeps running):", reason);
});
