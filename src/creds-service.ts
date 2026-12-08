#!/usr/bin/env -S node --experimental-strip-types

import { createServer } from "node:http";
import { mkdirSync, unlinkSync, chmodSync } from "node:fs";
import { join } from "node:path";
import Docker from "dockerode";
import { loadConfig } from "./config.ts";
import { LABEL_MANAGED, LABEL_DRONE, LABEL_REPO, listDrones, readRepoInfo, writeRepoInfo, writeRepos, ensureForgejoBridge, type RepoInfo } from "./docker.ts";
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
}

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
    if (d.state === "running" && d.repo) {
      cm?.createSocket(d.name);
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
    }
  }
}

// Watch Docker events
async function watchEvents() {
  const stream = await docker.getEvents({
    filters: {
      type: ["container"],
      label: [`${LABEL_MANAGED}=true`],
    },
  });

  console.log("Watching Docker events...");

  stream.on("data", (chunk: Buffer) => {
    const event = JSON.parse(chunk.toString());
    const droneName = event.Actor?.Attributes?.[LABEL_DRONE];
    if (!droneName) return;

    if (event.Action === "start") {
      const repo = event.Actor.Attributes[LABEL_REPO];
      cm?.createSocket(droneName);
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
    }
  });

  stream.on("error", (err: Error) => {
    console.error("Docker event stream error:", err);
    process.exit(1);
  });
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
  mgmtServer?.close();
  process.exit(0);
});
process.on("SIGTERM", () => {
  sm.shutdown();
  pm.shutdown();
  cm?.shutdown();
  mgmtServer?.close();
  process.exit(0);
});

await recover();
mgmtServer = startManagementSocket();
await watchEvents();
scheduleReaper(30_000);
