#!/usr/bin/env -S node --experimental-strip-types

import { existsSync, readFileSync } from "node:fs";
import { resolve, basename, join } from "node:path";
import { Command } from "commander";
import { loadConfig } from "./config.ts";
import {
  createClient,
  droneName,
  forgejoFroneName,
  findDrone,
  listDrones,
  stopDrone,
  startDrone,
  removeDrone,
  readRepos,
  readRepoInfo,
  execInDrone,
} from "./docker.ts";
import { spawn, normalizeRepoArg } from "./spawn.ts";
import { defaultSocketDir, hasWork, listOrphans, removePath, reposDir } from "./gc.ts";
import { msg, status, HatcheryError } from "./zerg.ts";
import {
  accountLoginPath,
  applyClaudeAuth,
  hasAccountLogin,
  parseClaudeAuthMode,
  readClaudeAuthMode,
  writeClaudeAuthMode,
} from "./claude-auth.ts";
import { managementCall } from "./management-client.ts";
import type { AdminRow, ComputeService } from "./compute/service.ts";
import type { ReapReport } from "./compute/reaper.ts";
import { registerEnvCommands } from "./env/env.ts";
import { envName, listProjects, PROJECT_RE } from "./env/project.ts";
import { aclSnippet, loadTailnetConfig } from "./compute/tailnet.ts";
import { listDroneDevices, loadDevicesConfig, parseDeviceKind, readDroneDevices } from "./devices/ios.ts";
import type { DevicesResult } from "./devices/management.ts";

/** Resolve a CLI argument to the drone name, handling local paths, org/repo, and host/org/repo. */
function resolveDroneName(repo: string): string {
  const localPath = resolve(repo);
  if (existsSync(localPath)) {
    return `hatchery-${basename(localPath)}`;
  }
  // A bare project name ("contro") is that project's environment (hatchery v2).
  if (PROJECT_RE.test(repo)) return envName(repo);
  repo = normalizeRepoArg(repo) ?? repo;
  const parts = repo.split("/");
  if (parts.length === 3) {
    return forgejoFroneName(parts[0], `${parts[1]}/${parts[2]}`);
  }
  return droneName(repo);
}

const program = new Command();

program.name("hatchery").description("Manage devcontainer drones on the hive");

program
  .command("spawn")
  .argument("<repo>", "Repository to spawn (org/repo for GitHub, host/org/repo for Forgejo)")
  .option("--repos <repos>", "Additional repos for token access (comma-separated org/repo)")
  .option("--kvm", "Pass /dev/kvm into the drone (Android emulators, VMs)")
  .option("--github <repos>", "Additional GitHub repos for a Forgejo drone (comma-separated org/repo)")
  .option("--hostname <hostname>", "Override Tailscale hostname for the drone")
  .option("--timeout <minutes>", "Minutes to wait for the container to start, including the image build", "15")
  .option("--claude-auth <mode>", "Claude Code auth: token (connect-claude, default) or login (/login, full account)")
  .description("Spawn a new drone from a repository")
  .action(async (repo: string, opts: { repos?: string; hostname?: string; kvm?: boolean; github?: string; timeout: string; claudeAuth?: string }) => {
    const config = loadConfig();
    const docker = createClient();
    const extraRepos = opts.repos ? opts.repos.split(",").map((r: string) => r.trim()) : [];
    const githubRepos = opts.github ? opts.github.split(",").map((r: string) => r.trim()).filter(Boolean) : [];
    const timeoutMinutes = Number(opts.timeout);
    if (!(timeoutMinutes > 0)) throw new Error("--timeout must be a positive number of minutes");
    const claudeAuth = opts.claudeAuth ? parseClaudeAuthMode(opts.claudeAuth) : undefined;
    await spawn(docker, repo, config, extraRepos, opts.hostname, opts.kvm ?? false, githubRepos, timeoutMinutes, claudeAuth);
  });

program
  .command("list")
  .description("List all drones in the hive")
  .action(async () => {
    const config = loadConfig();
    const docker = createClient();
    const drones = await listDrones(docker);
    if (drones.length === 0) {
      console.log(msg.noDrones);
      return;
    }
    for (const d of drones) {
      console.log(status(d.name, d.state));
      const mode = readClaudeAuthMode(config.socketDir, d.name);
      if (mode === "token" && hasAccountLogin(d.name)) console.log(msg.accountLogin(accountLoginPath(d.name)));
    }
  });

program
  .command("status")
  .argument("<org/repo>", "GitHub repository")
  .description("Show status of a specific drone")
  .action(async (repo: string) => {
    const config = loadConfig();
    const docker = createClient();
    const name = resolveDroneName(repo);
    const d = await findDrone(docker, name);
    if (!d) {
      console.error(msg.droneNotFound);
      process.exit(1);
    }
    const mode = readClaudeAuthMode(config.socketDir, d.name);
    console.log(status(d.name, d.state));
    console.log(`  Repo:      ${d.repo}`);
    console.log(`  Container: ${d.id.slice(0, 12)}`);
    console.log(`  Claude:    ${mode}`);
    if (mode === "token" && hasAccountLogin(d.name)) console.log(msg.accountLogin(accountLoginPath(d.name)));
  });

program
  .command("burrow")
  .argument("<org/repo>", "GitHub repository")
  .description("Stop a drone (burrow underground)")
  .action(async (repo: string) => {
    const docker = createClient();
    const name = resolveDroneName(repo);
    const d = await findDrone(docker, name);
    if (!d) {
      console.error(msg.droneNotFound);
      process.exit(1);
    }
    await stopDrone(docker, d.id);
    console.log(msg.burrowComplete);
  });

program
  .command("unburrow")
  .argument("<org/repo>", "GitHub repository")
  .description("Start a stopped drone (emerge from the ground)")
  .action(async (repo: string) => {
    const config = loadConfig();
    const docker = createClient();
    const name = resolveDroneName(repo);
    const d = await findDrone(docker, name);
    if (!d) {
      console.error(msg.droneNotFound);
      process.exit(1);
    }
    await startDrone(docker, d.id);
    // Catches a mode that was switched while the drone was burrowed.
    await applyClaudeAuth(docker, { ...d, state: "running" }, readClaudeAuthMode(config.socketDir, name));

    // Re-authenticate tailscale — env vars from initial `devcontainer up` are
    // not persisted in the container config, so after a host reboot the drone
    // loses its tailnet membership and `docker start` alone can't restore it.
    if (config.headscaleAuthKey && config.tailscaleDomain) {
      const loginServer = config.tailscaleDomain.startsWith("http")
        ? config.tailscaleDomain
        : `https://${config.tailscaleDomain}`;
      const result = await execInDrone(docker, d.id, [
        "sudo", "tailscale", "up",
        "--reset",
        `--login-server=${loginServer}`,
        `--authkey=${config.headscaleAuthKey}`,
        `--hostname=${name.replace(/\./g, "-")}`,
      ]);
      if (result.exitCode !== 0) {
        console.error(`Tailscale re-auth failed: ${result.output.trim()}`);
      }
    }

    console.log(msg.unburrowComplete);
  });

program
  .command("reauth")
  .argument("[org/repo]", "Re-auth only this drone (default: all running drones)")
  .description("Re-authenticate Tailscale in running drones (use after a Tailscale outage)")
  .action(async (repo?: string) => {
    const config = loadConfig();
    if (!config.headscaleAuthKey || !config.tailscaleDomain) {
      console.error("Tailscale not configured.");
      process.exit(1);
    }
    const docker = createClient();

    let targets;
    if (repo) {
      const name = resolveDroneName(repo);
      const d = await findDrone(docker, name);
      if (!d) {
        console.error(msg.droneNotFound);
        process.exit(1);
      }
      if (d.state !== "running") {
        console.error(`Drone ${d.name} is not running (state: ${d.state}). Unburrow it first.`);
        process.exit(1);
      }
      targets = [d];
    } else {
      const drones = await listDrones(docker);
      targets = drones.filter((d) => d.state === "running");
    }

    const loginServer = config.tailscaleDomain.startsWith("http")
      ? config.tailscaleDomain
      : `https://${config.tailscaleDomain}`;
    for (const d of targets) {
      process.stdout.write(`Re-authing ${d.name}... `);
      // `tailscale down` first to fully tear down the wgengine + magicsock/DERP
      // connections. A bare `tailscale up` reconfigures prefs but can leave stale
      // DERP state wedged: the host still reaches the drone LAN-direct, but remote
      // peers can't establish a disco/WireGuard session over DERP, so SSH from off
      // the LAN times out during banner exchange. Tearing down and back up rebuilds
      // that state in-process — same effect as restarting tailscaled, without the
      // sledgehammer of `docker restart` (which would kill the drone's dev session).
      await execInDrone(docker, d.id, ["tailscale", "down"]); // best-effort
      const result = await execInDrone(docker, d.id, [
        "tailscale", "up",
        "--reset",
        `--login-server=${loginServer}`,
        `--authkey=${config.headscaleAuthKey}`,
        `--hostname=${d.name.replace(/\./g, "-")}`,
      ]);
      console.log(result.exitCode === 0 ? "✓" : `✗ ${result.output.trim()}`);
    }
  });


program
  .command("claude-auth")
  .argument("<org/repo>", "Drone identifier (org/repo or local path)")
  .argument("[mode]", "token (connect-claude, inference only) or login (/login, full account)")
  .description("Show or set how Claude Code authenticates in a drone")
  .action(async (repo: string, modeArg?: string) => {
    const config = loadConfig();
    const docker = createClient();
    const name = resolveDroneName(repo);
    const d = await findDrone(docker, name);
    if (!d) {
      console.error(msg.droneNotFound);
      process.exit(1);
    }
    if (!modeArg) {
      console.log(readClaudeAuthMode(config.socketDir, name));
      return;
    }
    const mode = parseClaudeAuthMode(modeArg);
    writeClaudeAuthMode(config.socketDir, name, mode);
    await applyClaudeAuth(docker, d, mode);
    console.log(msg.claudeAuthSet(mode, d.state !== "running"));
  });

program
  .command("slay")
  .argument("<org/repo>", "GitHub repository")
  .description("Remove a drone permanently")
  .action(async (repo: string) => {
    const docker = createClient();
    const name = resolveDroneName(repo);
    const d = await findDrone(docker, name);
    if (!d) {
      console.error(msg.droneNotFound);
      process.exit(1);
    }
    await removeDrone(docker, d.id);
    console.log(msg.slayComplete);
    console.log(`  Worktrees kept at ${join(reposDir, name)} — 'hatchery gc' reclaims them.`);
  });

program
  .command("gc")
  .option("--force", "actually delete (default: report only)")
  .option("--include-dirty", "also delete orphans holding uncommitted or unpushed work")
  .description("Reclaim host state left behind by slain drones")
  .action(async (opts: { force?: boolean; includeDirty?: boolean }) => {
    const docker = createClient();
    const orphans = await listOrphans(docker, defaultSocketDir());

    if (orphans.length === 0) {
      console.log(msg.gcNothing);
      return;
    }

    const skipped = opts.includeDirty ? [] : orphans.filter(hasWork);
    const targets = orphans.filter((o) => !skipped.includes(o));

    for (const o of orphans) {
      const notes = [`${o.worktrees} worktrees`];
      if (o.dirty.length > 0) notes.push(`dirty: ${o.dirty.join(", ")}`);
      if (o.unpushed.length > 0) notes.push(`unpushed: ${o.unpushed.join(", ")}`);
      const mark = skipped.includes(o) ? "skip" : opts.force ? "DELETE" : "would delete";
      console.log(`  [${mark}] ${o.name} (${notes.join("; ")})`);
    }

    if (skipped.length > 0) {
      console.log(`\n  ${skipped.length} orphan(s) hold work — left alone. --include-dirty overrides.`);
    }

    if (!opts.force) {
      console.log(`\n  ${targets.length} orphan(s) reclaimable. Re-run with --force.`);
      return;
    }

    let failed = 0;
    for (const o of targets) {
      for (const p of o.paths) {
        const res = removePath(p);
        if (!res.ok) {
          failed++;
          console.error(`  ✗ ${res.error}`);
        }
      }
    }
    console.log(failed === 0 ? `\n  ${msg.gcComplete}` : `\n  Reclaimed with ${failed} failure(s).`);
  });

registerEnvCommands(program, { loadConfig, createClient });

// --- repo subcommands for multi-repo access ---

/** Update a drone's repo scope via the creds-service management socket. */
async function managementRequest(
  socketDir: string,
  drone: string,
  list: string[],
  target: "repos" | "github" = "repos",
): Promise<void> {
  await managementCall(socketDir, "POST", "/update", target === "github" ? { drone, github: list } : { drone, repos: list });
}

const repoCmd = program
  .command("repo")
  .description("Manage multi-repo access for drones");

repoCmd
  .command("list")
  .argument("<org/repo>", "Drone identifier (org/repo or local path)")
  .description("List repos a drone has token access to")
  .action(async (repo: string) => {
    const config = loadConfig();
    const name = resolveDroneName(repo);
    const repos = readRepos(config.socketDir, name);
    if (!repos) {
      console.error(msg.droneNotFound);
      process.exit(1);
    }
    console.log(`Repos for ${name}:`);
    for (const r of repos) {
      console.log(`  ${r}`);
    }
  });

repoCmd
  .command("connect")
  .argument("<org/repo>", "Drone identifier (org/repo or local path)")
  .argument("<extra-repo>", "Repository to add access for (org/repo)")
  .option("--github", "Add a GitHub repo instead of one on the drone's own forge")
  .description("Grant a drone token access to an additional repo")
  .action(async (repo: string, extraRepo: string, opts: { github?: boolean }) => {
    const config = loadConfig();
    const docker = createClient();
    const name = resolveDroneName(repo);
    const drone = await findDrone(docker, name);
    if (!drone) {
      console.error(msg.droneNotFound);
      process.exit(1);
    }
    const info = readRepoInfo(config.socketDir, name);
    const target = opts.github ? "github" : "repos";
    const current = opts.github
      ? (info?.github ?? [])
      : (readRepos(config.socketDir, name) ?? drone.repo.split(",").map((r: string) => r.trim()).filter(Boolean));
    if (current.includes(extraRepo)) {
      console.log(msg.repoAlreadyConnected);
      return;
    }
    await managementRequest(config.socketDir, name, [...current, extraRepo], target);
    console.log(msg.repoConnected);
  });

repoCmd
  .command("disconnect")
  .argument("<org/repo>", "Drone identifier (org/repo or local path)")
  .argument("<extra-repo>", "Repository to remove access for (org/repo)")
  .option("--github", "Remove a GitHub repo instead of one on the drone's own forge")
  .description("Revoke a drone's token access to a repo")
  .action(async (repo: string, extraRepo: string, opts: { github?: boolean }) => {
    const config = loadConfig();
    const docker = createClient();
    const name = resolveDroneName(repo);
    const drone = await findDrone(docker, name);
    if (!drone) {
      console.error(msg.droneNotFound);
      process.exit(1);
    }
    const info = readRepoInfo(config.socketDir, name);
    const target = opts.github ? "github" : "repos";
    const current = opts.github
      ? (info?.github ?? [])
      : (readRepos(config.socketDir, name) ?? drone.repo.split(",").map((r: string) => r.trim()).filter(Boolean));
    if (!current.includes(extraRepo)) {
      console.log(msg.repoNotConnected);
      return;
    }
    const next = current.filter((r: string) => r !== extraRepo);
    // Die GitHub-Liste darf leer werden, die des eigenen Forge nicht -- dort
    // steckt das Workspace-Repo drin.
    if (!opts.github && next.length === 0) {
      console.error(msg.repoCannotRemovePrimary);
      process.exit(1);
    }
    await managementRequest(config.socketDir, name, next, target);
    console.log(msg.repoDisconnected);
  });

// --- devices: iOS simulator VM per drone, opt-in (docs/devices.mdx) ---

const devicesCmd = program.command("devices").description("Devices a drone may use (ios: ssh to the macOS VM)");

async function devicesSet(repo: string, device: string, enabled: boolean): Promise<void> {
  const kind = parseDeviceKind(device);
  const name = resolveDroneName(repo);
  const r = await managementCall<DevicesResult>(loadConfig().socketDir, "POST", "/devices", { drone: name, device: kind, enabled });
  if (enabled) {
    console.log(`${kind} enabled for ${name}.`);
    if (!r.configured) console.log("  Note: devices.ios is not enabled in config.json; the drone gets devices.sock once it is (docs/devices.mdx).");
    else if (r.socket) console.log("  devices.sock is up; in the drone: ssh ios-dev hatchery-sim status");
    else console.log("  The drone is not running; it gets devices.sock when it starts.");
  } else {
    console.log(`${kind} disabled for ${name}; its devices.sock is gone and its open ssh connections are cut.`);
    console.log("  Certificates it already has stay valid until they expire (certValidityMin, default 60 min).");
  }
}

devicesCmd
  .command("enable")
  .argument("<drone>", "Drone (org/repo, path) or environment (project name)")
  .argument("<device>", "ios")
  .description("Let a drone use a device (creates its devices.sock)")
  .action((repo: string, device: string) => devicesSet(repo, device, true));

devicesCmd
  .command("disable")
  .argument("<drone>", "Drone (org/repo, path) or environment (project name)")
  .argument("<device>", "ios")
  .description("Take a device away from a drone (removes its devices.sock)")
  .action((repo: string, device: string) => devicesSet(repo, device, false));

devicesCmd
  .command("list")
  .argument("[drone]", "Drone (org/repo, path) or environment; default: all")
  .argument("[device]", "ios (accepted for symmetry; ios is the only device)")
  .description("Show which drones may use which devices")
  .action((repo?: string, device?: string) => {
    if (device) parseDeviceKind(device);
    const socketDir = loadConfig().socketDir;
    if (repo) {
      const name = resolveDroneName(repo);
      const d = readDroneDevices(socketDir, name);
      console.log(`${name}: ${d.length ? d.join(", ") : "none"}`);
      return;
    }
    const all = listDroneDevices(socketDir);
    if (all.length === 0) console.log("No drone has devices enabled.");
    for (const e of all) console.log(`${e.drone}: ${e.devices.join(", ")}`);
  });

devicesCmd
  .command("ca")
  .argument("[device]", "ios")
  .description("Print the CA public key the macOS VM must trust (devices/ios/install.sh)")
  .action((device?: string) => {
    if (device) parseDeviceKind(device);
    const cfg = loadConfig();
    const ios = loadDevicesConfig(cfg.devices, cfg.socketDir).ios;
    if (!ios) throw new Error("devices.ios is not configured in config.json (docs/devices.mdx)");
    try {
      process.stdout.write(readFileSync(`${ios.caKey}.pub`, "utf8"));
    } catch {
      throw new Error(`${ios.caKey}.pub does not exist yet: the creds-service creates it at start when devices.ios is enabled`);
    }
  });

// --- compute: disposable worker machines (docs/compute.mdx) ---
//
// Thin client: the ledger and keys under <socketDir>/_compute belong to the
// creds container (root, 0700), so every command goes through the
// creds-service management socket (src/compute/management.ts).

function computeCall<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<T> {
  // reap rescues /work over SSH before deleting: allow it to take a while.
  return managementCall<T>(loadConfig().socketDir, method, path, body, { timeoutMs: 30 * 60_000 });
}

function age(fromIso: string): string {
  const min = Math.max(0, Math.round((Date.now() - Date.parse(fromIso)) / 60_000));
  return min < 60 ? `${min}m` : `${Math.floor(min / 60)}h${String(min % 60).padStart(2, "0")}m`;
}

const computeCmd = program.command("compute").description("Disposable worker machines for drones (hatchery-compute)");

computeCmd
  .command("list")
  .option("--all", "include destroyed machines still in the ledger")
  .description("List worker machines (ledger + provider)")
  .action(async (opts: { all?: boolean }) => {
    const { machines: rows } = await computeCall<{ machines: AdminRow[] }>(
      "GET",
      `/compute/machines${opts.all ? "?all=1" : ""}`,
    );
    if (rows.length === 0) {
      console.log("No worker machines.");
      return;
    }
    for (const r of rows) {
      const left = Date.parse(r.expiresAt) - Date.now();
      const expires = !r.expiresAt ? "" : left > 0 ? `expires in ${age(new Date(Date.now() - left).toISOString())}` : "expired";
      console.log(
        `  ${r.state.padEnd(9)} ${r.name.padEnd(22)} ${r.drone} agent=${r.agent} ${r.type}${r.location ? `@${r.location}` : ""} ` +
          `age ${age(r.createdAt)} ${r.costEur.toFixed(2)} EUR ${expires}` +
          `${r.ready ? "" : r.state === "live" && !r.retiring ? " (booting)" : " (not ready)"}${r.retiring ? " retiring" : ""}` +
          `${r.state === "live" && r.idleMinutes !== undefined ? ` idle ${r.idleMinutes}m` : ""}` +
          `${typeof r.load5 === "number" ? ` load5 ${r.load5}` : ""}${r.tailnetHost && r.state === "live" ? ` tailnet ${r.tailnetHost}` : ""}` +
          `${r.destroyReason ? ` [${r.destroyReason}]` : ""}`,
      );
    }
  });

computeCmd
  .command("status")
  .description("Budget spent/left today and limits")
  .action(async () => {
    const s = await computeCall<ReturnType<ComputeService["status"]>>("GET", "/compute/status");
    console.log(`  Host id:   ${s.hostId} (${s.location}, image ${s.image})`);
    console.log(`  Today:     ${s.spentTodayEur.toFixed(2)} EUR spent, ${s.budgetLeftEur.toFixed(2)} EUR left of ${s.dailyBudgetEur.toFixed(2)}`);
    console.log(`  Machines:  ${s.liveMachines} live`);
    console.log(
      `  Limits:    maxMachines ${s.limits.maxMachines}, perDrone ${s.limits.maxMachinesPerDrone}, ` +
        `maxCores ${s.limits.maxCores}, maxHours ${s.limits.maxHours}, defaultHours ${s.limits.defaultHours}`,
    );
    console.log(
      `  Policy:    default ${s.defaultType}, deleted when idle ${s.idleMinutes} min and <= ${s.hourEndMinutes} min left ` +
        `in the paid hour, upgrade suggested after ${s.upgradeAfterMinutes} min at the limit`,
    );
  });

computeCmd
  .command("reap")
  .option("--dry-run", "only show what would be deleted")
  .description("Run the cleanup once (rescue, then delete stray machines)")
  .action(async (opts: { dryRun?: boolean }) => {
    const report = await computeCall<ReapReport>("POST", "/compute/reap", { dryRun: !!opts.dryRun });
    for (const p of report.pruned ?? []) console.log(`  [pruned] ${p}`);
    if (report.actions.length === 0) {
      console.log(msg.reaperClean);
      return;
    }
    for (const a of report.actions) {
      const mark = a.error ? "FAILED" : a.done ? "done" : "would";
      console.log(`  [${mark}] ${a.rule.padEnd(12)} ${a.name} ${a.drone} — ${a.detail}${a.error ? `: ${a.error}` : ""}`);
      for (const r of a.rescued) console.log(`           rescued: ${r}`);
    }
  });

computeCmd
  .command("destroy")
  .argument("<name>", "machine name (or provider id)")
  .description("Delete a worker machine now")
  .action(async (name: string) => {
    const r = await computeCall<{ ok: true; costEur: number }>("DELETE", `/compute/machines/${encodeURIComponent(name)}`);
    console.log(`${msg.workerReabsorbed} ${name} (${r.costEur.toFixed(2)} EUR)`);
  });

computeCmd
  .command("acl")
  .argument("[projects...]", "projects (default: every project under ~/.hatchery/projects)")
  .description("Print the Headscale policy snippet for work machines and environments (not applied)")
  .action((projects: string[]) => {
    const config = loadConfig();
    const raw = (config.compute as { tailnet?: unknown } | undefined)?.tailnet;
    const tn = loadTailnetConfig(raw ?? { headscaleUrl: "https://headscale.invalid" }, process.env)!;
    const list = projects.length ? projects : listProjects();
    if (list.length === 0) console.error("No projects yet (hatchery env create <project>); printing an empty snippet.");
    process.stdout.write(aclSnippet(tn, list));
  });

program.parseAsync().catch((err) => {
  if (err instanceof HatcheryError) {
    console.error(`\n  ${err.message}\n`);
    process.exit(1);
  }
  throw err;
});
