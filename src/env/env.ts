/**
 * `hatchery env …`: environments (hatchery v2), one per project. A container
 * from the uniform image (images/env), started in seconds, no clone, no
 * devcontainer build. See src/env/project.ts for the on-disk model.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type Docker from "dockerode";
import type { Command } from "commander";
import type { Config } from "../config.ts";
import {
  LABEL_DRONE,
  LABEL_MANAGED,
  LABEL_REPO,
  readRepos,
  removeDrone,
  startDrone,
  stopDrone,
  writeRepos,
  type Drone,
} from "../docker.ts";
import { reposDir } from "../gc.ts";
import { tailscaleHostname } from "../spawn.ts";
import {
  accountLoginPath,
  applyClaudeAuth,
  claudeAuthSection,
  hasAccountLogin,
  parseClaudeAuthMode,
  readClaudeAuthMode,
  writeClaudeAuthMode,
  type ClaudeAuthMode,
} from "../claude-auth.ts";
import { HeadscaleClient, envTag, loadTailnetConfig } from "../compute/tailnet.ts";
import { HatcheryError, msg } from "../zerg.ts";
import {
  LABEL_KIND,
  LABEL_PROJECT,
  ensureProject,
  envClaudeMd,
  envName,
  parseRepoList,
  projectDir,
  projektMdPath,
  readDescription,
  validateProject,
} from "./project.ts";

export function envImage(env: NodeJS.ProcessEnv = process.env): string {
  return env.HATCHERY_ENV_IMAGE || "hatchery-env:latest";
}

export interface EnvPaths {
  socketDir: string;
  /** ~/.hatchery/repos */
  reposDir: string;
  /** ~/.hatchery/projects */
  home: string;
  hostKey: string;
}

export function defaultPaths(config: Pick<Config, "socketDir">): EnvPaths {
  return {
    socketDir: config.socketDir,
    reposDir,
    home: homedir(),
    hostKey: join(homedir(), ".hatchery", "drone_ssh_host_key"),
  };
}

/** Container spec of an environment (pure; tested). */
export function envContainerSpec(opts: {
  project: string;
  repos: string[];
  image: string;
  paths: EnvPaths;
  tun: boolean;
  /** Docker network (HATCHERY_ENV_NETWORK); default bridge. */
  network?: string;
}): Docker.ContainerCreateOptions {
  const name = envName(opts.project);
  const { paths } = opts;
  return {
    name,
    Image: opts.image,
    Hostname: tailscaleHostname(name),
    Labels: {
      [LABEL_MANAGED]: "true",
      [LABEL_DRONE]: name,
      // Fallback scope for the creds-service if <name>.repos.json is missing.
      [LABEL_REPO]: opts.repos.join(","),
      [LABEL_KIND]: "env",
      [LABEL_PROJECT]: opts.project,
    },
    Env: [`HATCHERY_PROJECT=${opts.project}`],
    HostConfig: {
      Binds: [
        `${join(paths.socketDir, name)}:/var/run/hatchery-sockets`,
        `${join(paths.reposDir, name, "worktrees")}:/workspaces/worktrees`,
        `${join(paths.home, ".hatchery", "projects", opts.project)}:/workspaces/project:ro`,
        `${paths.hostKey}:/var/run/hatchery-host-key:ro`,
      ],
      RestartPolicy: { Name: "unless-stopped" },
      ...(opts.network ? { NetworkMode: opts.network } : {}),
      // Tailscale in kernel mode, like drones; without /dev/net/tun the
      // entrypoint falls back to userspace networking.
      CapAdd: ["NET_ADMIN", "NET_RAW"],
      ...(opts.tun ? { Devices: [{ PathOnHost: "/dev/net/tun", PathInContainer: "/dev/net/tun", CgroupPermissions: "rwm" }] } : {}),
    },
  };
}

export async function listEnvs(docker: Docker): Promise<(Drone & { project: string })[]> {
  const cs = await docker.listContainers({ all: true, filters: { label: [`${LABEL_MANAGED}=true`, `${LABEL_KIND}=env`] } });
  return cs.map((c) => ({
    name: c.Labels[LABEL_DRONE],
    repo: c.Labels[LABEL_REPO],
    project: c.Labels[LABEL_PROJECT],
    id: c.Id,
    state: c.State,
  }));
}

export async function findEnv(docker: Docker, project: string) {
  const name = envName(project);
  return (await listEnvs(docker)).find((e) => e.name === name) ?? null;
}

async function requireEnv(docker: Docker, project: string) {
  const e = await findEnv(docker, project);
  if (!e) throw new HatcheryError(`No environment for project ${project}. Create it: hatchery env create ${project} --repos org/repo`);
  return e;
}

/** docker exec with env vars that never land in the container config. */
async function execWithEnv(docker: Docker, id: string, cmd: string[], env: Record<string, string>, user = "root"): Promise<{ exitCode: number; output: string }> {
  const exec = await docker.getContainer(id).exec({
    Cmd: cmd,
    Env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
    User: user,
    AttachStdout: true,
    AttachStderr: true,
  });
  const stream = await exec.start({ hijack: true, stdin: false });
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    stream.on("data", (c: Buffer) => chunks.push(c));
    stream.on("end", () => resolve());
    stream.on("error", reject);
  });
  const info = await exec.inspect();
  // Strip docker's 8-byte stream headers for readability.
  const raw = Buffer.concat(chunks);
  let out = "";
  for (let i = 0; i + 8 <= raw.length; ) {
    const len = raw.readUInt32BE(i + 4);
    out += raw.subarray(i + 8, i + 8 + len).toString("utf8");
    i += 8 + len;
  }
  return { exitCode: info.ExitCode ?? -1, output: out || raw.toString("utf8") };
}

function loginServer(config: Config, tailnetUrl?: string): string {
  if (tailnetUrl) return tailnetUrl;
  return config.tailscaleDomain.startsWith("http") ? config.tailscaleDomain : `https://${config.tailscaleDomain}`;
}

/**
 * Pre-auth key for an environment that is not in the tailnet yet: a fresh
 * single-use key tagged for the project when compute.tailnet is configured
 * (so the Headscale ACL can tell projects apart), otherwise the shared drone key.
 */
async function envJoinKey(config: Config, project: string): Promise<{ key: string; server: string; tagged: boolean }> {
  const raw = (config.compute as { tailnet?: unknown } | undefined)?.tailnet;
  const tn = raw === undefined ? null : loadTailnetConfig(raw, process.env);
  if (tn?.enabled) {
    const key = await new HeadscaleClient(tn).createPreAuthKey({ tags: [envTag(tn, project)], ephemeral: false });
    return { key, server: tn.headscaleUrl, tagged: true };
  }
  return { key: config.headscaleAuthKey, server: loginServer(config), tagged: false };
}

async function inTailnet(docker: Docker, id: string): Promise<boolean> {
  for (let i = 0; i < 10; i++) {
    const r = await execWithEnv(docker, id, ["sh", "-c", "tailscale status --json 2>/dev/null | jq -r '.BackendState // empty'"], {});
    const state = r.output.trim();
    if (state === "Running") return true;
    if (state && state !== "NoState") return false;
    await new Promise((res) => setTimeout(res, 500));
  }
  return false;
}

/** SSH keys, tailnet join (only if needed), MCP + skill. Never throws for tailnet trouble. */
export async function envPostStart(docker: Docker, config: Config, project: string, id: string): Promise<void> {
  const env: Record<string, string> = {};
  if (config.githubUser) env.HATCHERY_GITHUB_USER = config.githubUser;
  if (!(await inTailnet(docker, id))) {
    try {
      const k = await envJoinKey(config, project);
      if (k.key) {
        env.HATCHERY_TS_AUTH_KEY = k.key;
        env.HATCHERY_TS_LOGIN_SERVER = k.server;
        env.HATCHERY_TS_HOSTNAME = tailscaleHostname(envName(project));
        if (!k.tagged) console.log("  Tailnet: shared drone key (no compute.tailnet config), so no per-project ACL tag.");
      }
    } catch (err) {
      console.error(`  Tailnet: no pre-auth key (${err instanceof Error ? err.message : err}); the environment stays outside the tailnet.`);
    }
  }
  const r = await execWithEnv(docker, id, ["/usr/local/bin/hatchery-env-post-start"], env);
  const out = r.output.trim();
  if (out) console.log(out.split("\n").map((l) => `  ${l}`).join("\n"));
  if (r.exitCode !== 0) console.error(`  hatchery-env-post-start exited ${r.exitCode}`);
}

function ensureHostKey(path: string): void {
  if (existsSync(path)) return;
  mkdirSync(join(path, ".."), { recursive: true });
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-f", path, "-N", "", "-C", "hatchery-drone-host-key"]);
}

export interface CreateEnvOptions {
  repos?: string[];
  claudeAuth?: ClaudeAuthMode;
  description?: string;
  image?: string;
  paths?: EnvPaths;
}

export async function createEnv(docker: Docker, config: Config, project: string, opts: CreateEnvOptions = {}): Promise<Drone> {
  validateProject(project);
  const name = envName(project);
  const paths = opts.paths ?? defaultPaths(config);
  if (await findEnv(docker, project)) {
    throw new HatcheryError(`The environment of ${project} exists already. Start it: hatchery env start ${project}`);
  }
  const repos = opts.repos?.length ? opts.repos : (readRepos(paths.socketDir, name) ?? []);
  if (repos.length === 0) throw new HatcheryError("Name the project's repos: --repos org/repo[,org/repo2]");

  const wrote = ensureProject(project, repos, { description: opts.description, home: paths.home });
  // The authoritative scope: outside every mount, read by the creds-service on container start.
  writeRepos(paths.socketDir, name, repos);
  mkdirSync(join(paths.socketDir, name), { recursive: true });

  let mode = opts.claudeAuth;
  if (mode) writeClaudeAuthMode(paths.socketDir, name, mode);
  else mode = readClaudeAuthMode(paths.socketDir, name);

  const claudeDir = join(paths.reposDir, name, "worktrees", ".claude");
  mkdirSync(claudeDir, { recursive: true });
  const claudeMd = join(claudeDir, "CLAUDE.md");
  if (!existsSync(claudeMd)) writeFileSync(claudeMd, envClaudeMd(project, repos, claudeAuthSection(mode)));
  ensureHostKey(paths.hostKey);

  const image = opts.image ?? envImage();
  try {
    await docker.getImage(image).inspect();
  } catch {
    throw new HatcheryError(`Image ${image} not found. Build it: images/env/build.sh`);
  }
  const container = await docker.createContainer(
    envContainerSpec({ project, repos, image, paths, tun: existsSync("/dev/net/tun"), network: process.env.HATCHERY_ENV_NETWORK || undefined }),
  );
  await container.start();
  const drone: Drone = { name, repo: repos.join(","), id: container.id, state: "running" };
  console.log(`  Project:   ${projektMdPath(project, paths.home)}${wrote ? " (new)" : ""}`);
  console.log(`  Repos:     ${repos.join(", ")}`);
  await envPostStart(docker, config, project, container.id);
  await applyClaudeAuth(docker, drone, mode, paths.reposDir);
  return drone;
}

export function shellCommand(id: string): string[] {
  return ["docker", "exec", "-it", "-u", "node", "-w", "/workspaces/worktrees", id, "bash", "-l"];
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function registerEnvCommands(program: Command, deps: { loadConfig: () => Config; createClient: () => Docker }): void {
  const env = program.command("env").description("Project environments (hatchery v2): Claude Code here, heavy work on the work machine");

  env
    .command("create")
    .argument("<project>", "project name (lowercase, digits, dashes)")
    .option("--repos <repos>", "the project's GitHub repos, comma-separated org/repo")
    .option("--claude-auth <mode>", "token (connect-claude, default) or login (/login, full account)")
    .option("--description <file>", "use this file as projekt.md (default: a template, existing one kept)")
    .description("Create and start a project's environment (seconds, no clone)")
    .action(async (project: string, opts: { repos?: string; claudeAuth?: string; description?: string }) => {
      const config = deps.loadConfig();
      const docker = deps.createClient();
      const d = await createEnv(docker, config, project, {
        repos: parseRepoList(opts.repos),
        claudeAuth: opts.claudeAuth ? parseClaudeAuthMode(opts.claudeAuth) : undefined,
        description: opts.description ? readDescription(opts.description) : undefined,
      });
      console.log(msg.spawnComplete);
      console.log(`  hatchery env shell ${project}     (or ssh -p 2222 node@${tailscaleHostname(d.name)} over the tailnet)`);
      console.log(`  then: connect-claude, claude`);
    });

  env
    .command("list")
    .description("List environments")
    .action(async () => {
      const config = deps.loadConfig();
      const envs = await listEnvs(deps.createClient());
      if (envs.length === 0) {
        console.log("No environments. hatchery env create <project> --repos org/repo");
        return;
      }
      for (const e of envs) {
        const repos = readRepos(config.socketDir, e.name) ?? (e.repo ? e.repo.split(",") : []);
        const mode = readClaudeAuthMode(config.socketDir, e.name);
        console.log(`  ${e.project.padEnd(20)} ${e.state.padEnd(8)} claude=${mode} repos=${repos.join(",")}`);
        if (mode === "token" && hasAccountLogin(e.name)) console.log(msg.accountLogin(accountLoginPath(e.name)));
      }
    });

  env
    .command("shell")
    .argument("<project>")
    .option("--print", "only print the command")
    .description("Open a shell in the environment (docker exec as node)")
    .action(async (project: string, opts: { print?: boolean }) => {
      const e = await requireEnv(deps.createClient(), project);
      const cmd = shellCommand(e.id.slice(0, 12));
      if (opts.print || !process.stdin.isTTY) {
        console.log(cmd.join(" "));
        return;
      }
      if (e.state !== "running") throw new HatcheryError(`The environment is ${e.state}: hatchery env start ${project}`);
      const r = spawnSync(cmd[0], cmd.slice(1), { stdio: "inherit" });
      process.exitCode = r.status ?? 1;
    });

  env
    .command("stop")
    .argument("<project>")
    .description("Stop the environment (data and project stay)")
    .action(async (project: string) => {
      const docker = deps.createClient();
      const e = await requireEnv(docker, project);
      if (e.state === "running") await stopDrone(docker, e.id);
      console.log(msg.burrowComplete);
    });

  env
    .command("start")
    .argument("<project>")
    .description("Start a stopped environment")
    .action(async (project: string) => {
      const config = deps.loadConfig();
      const docker = deps.createClient();
      const e = await requireEnv(docker, project);
      if (e.state !== "running") await startDrone(docker, e.id);
      await envPostStart(docker, config, project, e.id);
      await applyClaudeAuth(docker, { ...e, state: "running" }, readClaudeAuthMode(config.socketDir, e.name));
      console.log(msg.unburrowComplete);
    });

  env
    .command("rm")
    .argument("<project>")
    .description("Remove the environment's container (project, repo list and ~/.claude stay)")
    .action(async (project: string) => {
      const docker = deps.createClient();
      const e = await requireEnv(docker, project);
      await removeDrone(docker, e.id);
      console.log(msg.slayComplete);
      console.log(`  Kept: ${projectDir(project)} and ${join(reposDir, e.name)}. 'hatchery env create ${project}' brings it back.`);
    });

  env
    .command("describe")
    .argument("<project>")
    .option("--edit", "open projekt.md in $EDITOR")
    .description("Where the project description is, and the authoritative repo list")
    .action(async (project: string, opts: { edit?: boolean }) => {
      const config = deps.loadConfig();
      const path = projektMdPath(project);
      console.log(`  Host:        ${path}${existsSync(path) ? "" : " (missing)"}`);
      console.log(`  Environment: /workspaces/project/projekt.md (read-only)`);
      const repos = readRepos(config.socketDir, envName(project));
      console.log(`  Repo scope:  ${repos?.join(", ") || "(none)"}  — change with hatchery repo connect|disconnect ${project} <org/repo>`);
      if (opts.edit) {
        const editor = process.env.EDITOR || "vi";
        spawnSync(editor, [path], { stdio: "inherit" });
      }
    });
}
