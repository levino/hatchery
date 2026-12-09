/**
 * Projects and their environments on the host (hatchery v2, docs/hatchery-v2.mdx).
 *
 *   ~/.hatchery/projects/<project>/projekt.md   description for humans and agents,
 *                                               mounted read-only at /workspaces/project
 *   <socketDir>/hatchery-env-<project>.repos.json   authoritative repo scope (same file
 *                                               and mechanism as drones, outside every mount)
 *   ~/.hatchery/repos/hatchery-env-<project>/worktrees   ~/.claude + optional checkout
 *
 * An environment is a container labelled like a drone (hatchery.managed=true,
 * hatchery.drone=hatchery-env-<project>) plus hatchery.kind=env, so the
 * creds-service serves creds.sock / creds-forward.sock / compute.sock for it
 * exactly as for drones.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ENV_PREFIX } from "../compute/tailnet.ts";
import { HatcheryError } from "../zerg.ts";

export const LABEL_KIND = "hatchery.kind";
export const LABEL_PROJECT = "hatchery.project";

export const PROJECT_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;

export function projectsDir(home: string = homedir()): string {
  return join(home, ".hatchery", "projects");
}

export function validateProject(project: string): string {
  if (!PROJECT_RE.test(project)) {
    throw new HatcheryError(`Invalid project name "${project}": 1-40 chars, lowercase letters, digits and dashes, starting with a letter or digit.`);
  }
  return project;
}

/** Container / drone name of a project's environment. */
export function envName(project: string): string {
  return `${ENV_PREFIX}${validateProject(project)}`;
}

/** Inverse of envName, null for anything that is not an environment. */
export function projectOfEnv(name: string): string | null {
  if (!name.startsWith(ENV_PREFIX)) return null;
  const p = name.slice(ENV_PREFIX.length);
  return PROJECT_RE.test(p) ? p : null;
}

/** "a/b, c/d" → ["a/b", "c/d"]; GitHub org/repo only. */
export function parseRepoList(s: string | undefined): string[] {
  const repos = (s ?? "").split(",").map((r) => r.trim()).filter(Boolean);
  for (const r of repos) {
    if (!REPO_RE.test(r)) throw new HatcheryError(`"${r}" is not a GitHub repo (org/name)`);
  }
  return [...new Set(repos)];
}

export function projectDir(project: string, home?: string): string {
  return join(projectsDir(home), validateProject(project));
}

export function projektMdPath(project: string, home?: string): string {
  return join(projectDir(project, home), "projekt.md");
}

/** Projects that have a directory under ~/.hatchery/projects. */
export function listProjects(home?: string): string[] {
  try {
    return readdirSync(projectsDir(home), { withFileTypes: true })
      .filter((d) => d.isDirectory() && PROJECT_RE.test(d.name))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

/** Starting point for a new project description; agents read it first. */
export function projektTemplate(project: string, repos: string[], opts: { machineType?: string } = {}): string {
  const repoLines = repos.length ? repos.map((r) => `  - ${r}`).join("\n") : "  []";
  return `---
projekt: ${project}
repos:            # copy only: the authoritative list is on the host (hatchery repo list ${project})
${repoLines}
maschine:
  typ: ${opts.machineType ?? "cx53"}        # default: 16 vCPU / 32 GB, already large
  max_typ: ccx43   # resize only on upgradeSuggested (memory pressure at once, CPU after 45 min)
devcontainer: agent  # agents decide whether to run devcontainer up on the work machine
---

# ${project}

## Ziel

(Worum geht es in diesem Projekt? Wer nutzt es?)

## Anweisungen

- Repos auf der Arbeitsmaschine klonen (\`ssh <alias> 'cd /work/<agent> && git clone https://github.com/<org>/<repo>'\`),
  nicht in der Umgebung installieren oder bauen.
- Jeder Agent arbeitet in /work/<agent>.
- PRs gegen main, ein PR pro Aufgabe.

## Notizen

- Tests, Previews, Besonderheiten.
`;
}

/**
 * Creates the project directory and projekt.md. An existing projekt.md is kept
 * unless `description` (contents of --description <file>) replaces it.
 * Returns true if projekt.md was written.
 */
export function ensureProject(project: string, repos: string[], opts: { description?: string; home?: string } = {}): boolean {
  const dir = projectDir(project, opts.home);
  mkdirSync(dir, { recursive: true });
  const md = join(dir, "projekt.md");
  if (opts.description !== undefined) {
    writeFileSync(md, opts.description.endsWith("\n") ? opts.description : `${opts.description}\n`);
    return true;
  }
  if (existsSync(md)) return false;
  writeFileSync(md, projektTemplate(project, repos));
  return true;
}

export function readDescription(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    throw new HatcheryError(`Cannot read description file ${path}: ${err instanceof Error ? err.message : err}`);
  }
}

/** Global CLAUDE.md of the environment (CLAUDE_CONFIG_DIR/CLAUDE.md), written once. */
export function envClaudeMd(project: string, repos: string[], claudeAuthSection: string): string {
  return `# hatchery environment: ${project}

You are in the hatchery **environment** of the project \`${project}\`: a small container on a
shared host where you think, read and edit. Heavy work happens on the project's **work machine**.

## First: read the project description

\`/workspaces/project/projekt.md\` (read-only) says what the project is, which repos belong to it,
the machine type and project rules. Read it before anything else. To change it, ask the user
(\`hatchery env describe ${project}\` on the host).

## Rules

- **Do not install dependencies or build here.** No \`npm/pnpm install\`, \`cargo build\`, \`docker\`,
  test suites or dev servers in the environment. The host has little disk and CPU; this is what
  filled it up before. You have no sudo on purpose.
- **Get the work machine and clone there.** Use the \`hatchery-compute\` MCP tools (skill
  \`hatchery-compute\`): \`list\` first, then \`create\` (it hands out the project's shared machine
  if one is running). Work in your own folder \`/work/<agent>\`.
- A local checkout in \`/workspaces/worktrees/\` is fine for reading and editing code, never for
  installing or building.

## Git and GitHub on the work machine

Clone over HTTPS **on the machine**, inside an \`ssh\` session from here:

\`\`\`sh
ssh hc-<machine> 'cd /work/<agent> && git clone https://github.com/<org>/<repo> && cd <repo> && pnpm install && pnpm test'
ssh hc-<machine> 'cd /work/<agent>/<repo> && git push origin my-branch'
\`\`\`

Every \`ssh hc-…\` from this environment forwards the credential socket; the machine's git
credential helper gets a token through it. **Only while that ssh connection is open** can the
machine reach GitHub; the token is revoked when it ends. Without a session git on the machine
fails with "no SSH session with credential forwarding" — that is by design, not a bug. Never copy
tokens, keys or Claude credentials onto the machine. Open PRs with \`gh\` from here (same scope).

## Which repos you can reach

Tokens cover only this project's repos (${repos.length ? repos.map((r) => `\`${r}\``).join(", ") : "none yet"}).
Anything else is refused with HTTP 403. If you need another repo, ask the user to run on the host:
\`hatchery repo connect ${project} <org/repo>\`. Never work around a denial.

## Previews

If the machine joined the tailnet, \`list\` shows its \`tailnetHost\`: a dev server on the machine
is reachable for the user at \`http://<tailnetHost>:<port>\`.

## NEVER

- \`gh auth login\`, hardcoded tokens, \`credential.helper store\`
- installing or building in this environment
- copying credentials of any kind onto a work machine

${claudeAuthSection}`;
}
