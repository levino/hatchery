/**
 * cloud-init user-data for worker machines, plus the shell scripts the service
 * runs on them over SSH (load sample, rescue before delete).
 *
 * /work is a plain directory; every agent works in its own /work/<agent>, made
 * a git repo by `hatchery-workdir <agent>` (receive.denyCurrentBranch=updateInstead),
 * so a plain `git push --no-verify <alias>:/work/<agent> HEAD:refs/heads/main` from the drone updates
 * the checkout there. An older machine may still have /work itself as a repo;
 * the rescue script handles both.
 *
 * The YAML is emitted by hand: every scalar is a JSON string, and JSON strings
 * are valid YAML double-quoted scalars, so no value can break the structure.
 */
import { READY_MARKER, shellQuote } from "./ssh.ts";
import { FORWARD_READY_CHECK, forwardCommands, forwardFiles } from "./forward.ts";
import { TAILNET_READY_CHECK, TS_KEY_FILE, tailnetJoinCommands } from "./tailnet.ts";
import { NODE_HELPER, nodeHelperScript, TOOLCHAIN_PACKAGES, toolchainCommands } from "./toolchain.ts";

const ED25519_RE = /^ssh-ed25519 [A-Za-z0-9+/]+={0,3}( [\x21-\x7e][\x20-\x7e]*)?$/;
const PACKAGE_RE = /^[a-z0-9][a-z0-9.+-]{0,99}$/;
const HOST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const TS_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Mirrors /var/lib/hatchery/ready; failures write this file instead. */
export const FAILED_MARKER = "/var/lib/hatchery/failed";
export const HOST_ID_FILE = "/var/lib/hatchery/host-id";
export const WORK_DIR = "/work";
export const WORKDIR_HELPER = "/usr/local/bin/hatchery-workdir";
/** Where the rescue script writes bundles on the machine. */
export const RESCUE_OUT_DIR = "/var/lib/hatchery/rescue";
/** Agent folder names: what exec's `workdir` and hatchery-workdir accept. */
export const WORKDIR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const q = (s: string): string => JSON.stringify(s);

function validatePublicKey(publicKey: string): string {
  const k = publicKey.trim();
  if (k.includes("\n") || k.includes("\r") || !ED25519_RE.test(k)) {
    throw new Error("cloudinit: publicKey must be a single `ssh-ed25519 <base64> [comment]` line");
  }
  return k;
}

/** exec `background: true`: logs in <folder>/.hatchery-logs (git-excluded), or here without a folder. */
export const BG_LOG_DIR = ".hatchery-logs";
export const BG_LOG_DIR_ROOT = "/var/log/hatchery";

/**
 * Starts `command` detached and prints `hatchery-bg-pid <pid>`: own session
 * (setsid, so it is its own process group: `kill -- -<pid>` stops all of it),
 * nohup, stdin /dev/null, stdout+stderr appended to `log`. Nothing keeps the
 * ssh channel open, so exec returns at once. With setsid missing (it is in
 * util-linux, always on Debian/Ubuntu) it falls back to plain nohup.
 */
export function backgroundScript(command: string, logDir: string, log: string): string {
  return [
    `mkdir -p ${shellQuote(logDir)} || exit 1`,
    // keep the logs out of the folder's git repo (rescue bundles, pushes)
    `if [ -d .git ] && [ ${shellQuote(logDir)} = "$PWD/${BG_LOG_DIR}" ]; then grep -qx '/${BG_LOG_DIR}/' .git/info/exclude 2>/dev/null || { mkdir -p .git/info && echo '/${BG_LOG_DIR}/' >> .git/info/exclude; }; fi`,
    `printf '%s\n' "--- $(date -u +%Y-%m-%dT%H:%M:%SZ) started" >> ${shellQuote(log)}`,
    `if command -v setsid >/dev/null 2>&1; then setsid nohup sh -c ${shellQuote(command)} >> ${shellQuote(log)} 2>&1 < /dev/null &`,
    `else nohup sh -c ${shellQuote(command)} >> ${shellQuote(log)} 2>&1 < /dev/null & fi`,
    'echo "hatchery-bg-pid $!"',
  ].join("\n");
}

/** Per-folder environment written by hatchery-workdir, sourced by exec with `workdir`. */
export const WORKDIR_ENV = ".hatchery-env";
/** Touched (content: who) by hatchery-workdir and by exec with a workdir; the sampler reports its mtime. */
export const WORKDIR_USED = ".hatchery-used";
/** Folder -> port-range index, one `<name> <index>` line each (in /work). */
export const PORTS_FILE = ".hatchery-ports";
/** Port range of folder index i: PORT_BASE_START + PORT_RANGE_SIZE * i ... + PORT_RANGE_SIZE - 1. */
export const PORT_BASE_START = 20000;
export const PORT_RANGE_SIZE = 100;
/** Highest index whose range still fits below 65536. */
export const PORT_INDEX_MAX = Math.floor((65536 - PORT_BASE_START) / PORT_RANGE_SIZE) - 1;

/**
 * `hatchery-workdir <name>`: creates <workDir>/<name> as a git repo whose
 * checked-out branch accepts pushes (updateInstead) and prints its path.
 * Idempotent: an existing folder/repo is kept, only the config is (re)set.
 *
 * Several orchestrators share one machine, so each folder also gets its own
 * port range and docker compose project, written to <name>/.hatchery-env:
 *   PORT_BASE / PORT_MAX   PORT_BASE_START + 100 * index ... + 99
 *   COMPOSE_PROJECT_NAME   the folder name, lowercased, "." -> "-"
 * The index is allocated once per name in <workDir>/.hatchery-ports (smallest
 * free one) under flock, so concurrent calls never hand out a range twice.
 * .hatchery-env is git-excluded (no rescue bundle, no push conflicts).
 */
export function workdirHelperScript(workDir: string = WORK_DIR): string {
  return [
    "#!/bin/sh",
    "# hatchery-workdir <name>: /work/<name> as a git repo that accepts pushes into its checkout,",
    `# plus <name>/${WORKDIR_ENV} with this folder's port range and docker compose project name.`,
    "set -eu",
    'n="${1:-}"',
    'case "$n" in ""|.*|*[!A-Za-z0-9._-]*) echo "usage: hatchery-workdir <name>  (name: [A-Za-z0-9._-], max 64, not starting with .)" >&2; exit 2;; esac',
    '[ ${#n} -le 64 ] || { echo "hatchery-workdir: name too long (max 64)" >&2; exit 2; }',
    `W=${shellQuote(workDir)}`,
    'd="$W/$n"',
    'mkdir -p "$W"',
    `P="$W/${PORTS_FILE}"`,
    // One lock for the whole call: port index and git setup of the same name never interleave.
    'exec 9>>"$P.lock"',
    'if command -v flock >/dev/null 2>&1; then flock 9; fi',
    'touch "$P"',
    `idx=$(awk -v n="$n" '$1 == n { print $2; exit }' "$P")`,
    'if [ -z "$idx" ]; then',
    `  idx=$(awk '{ u[$2] = 1 } END { i = 0; while (i in u) i++; print i }' "$P")`,
    `  [ "$idx" -le ${PORT_INDEX_MAX} ] || { echo "hatchery-workdir: no free port range left (${PORT_INDEX_MAX + 1} folders)" >&2; exit 1; }`,
    '  printf "%s %s\\n" "$n" "$idx" >> "$P"',
    "fi",
    `base=$((${PORT_BASE_START} + ${PORT_RANGE_SIZE} * idx))`,
    `cp=$(printf '%s' "$n" | tr 'A-Z.' 'a-z-')`,
    'mkdir -p "$d"',
    '[ -e "$d/.git" ] || git init -q -b main "$d"',
    'git -C "$d" config receive.denyCurrentBranch updateInstead',
    // Reflogs are on by default in non-bare repos; the rescue script relies on them.
    'git -C "$d" config core.logAllRefUpdates true',
    // git-lfs is installed system-wide, but a push from the drone carries only LFS pointers and the
    // folder has no LFS server: the updateInstead checkout must not try to download (keep pointers;
    // copy the real files with tar, see the skill). Clones inside the folder are separate repos with full LFS.
    'if command -v git-lfs >/dev/null 2>&1; then git -C "$d" config filter.lfs.smudge "git-lfs smudge --skip -- %f"; git -C "$d" config filter.lfs.process "git-lfs filter-process --skip"; fi',
    `ex="$d/.git/info/exclude"; mkdir -p "$d/.git/info"; grep -qx '/${WORKDIR_ENV}' "$ex" 2>/dev/null || echo '/${WORKDIR_ENV}' >> "$ex"`,
    `grep -qx '/${BG_LOG_DIR}/' "$ex" 2>/dev/null || echo '/${BG_LOG_DIR}/' >> "$ex"`,
    `grep -qx '/${WORKDIR_USED}' "$ex" 2>/dev/null || echo '/${WORKDIR_USED}' >> "$ex"`,
    // Registers the folder's agent: the host's next sample shows it in list (agents, workDirUse).
    `printf '%s\\n' "$n" > "$d/${WORKDIR_USED}"`,
    `cat > "$d/${WORKDIR_ENV}.tmp" <<EOF`,
    "# written by hatchery-workdir: this folder's share of the machine. Use only these ports,",
    "# and prefix docker container/network/volume names with \\$COMPOSE_PROJECT_NAME.",
    "export HATCHERY_WORKDIR=$d",
    "export PORT_BASE=$base",
    `export PORT_MAX=$((base + ${PORT_RANGE_SIZE - 1}))`,
    "export COMPOSE_PROJECT_NAME=$cp",
    "EOF",
    `mv "$d/${WORKDIR_ENV}.tmp" "$d/${WORKDIR_ENV}"`,
    'echo "$d"',
    "",
  ].join("\n");
}

/**
 * User-data for a worker. root may log in with exactly `publicKey`, nothing
 * else (no passwords, no other users). git is installed only if the image lacks
 * it, so a prebuilt snapshot boots without touching apt. The ready marker is
 * written last, and only if setup succeeded; otherwise FAILED_MARKER says why.
 */
export function workerUserData(opts: {
  publicKey: string;
  hostId: string;
  extraPackages?: string[];
  /** Join the tailnet (src/compute/tailnet.ts); the machine is only ready once it has. */
  tailnet?: { authKey: string; loginServer: string; hostname: string };
}): string {
  const key = validatePublicKey(opts.publicKey);
  if (!HOST_ID_RE.test(opts.hostId)) throw new Error(`cloudinit: invalid hostId ${q(opts.hostId)}`);
  const extra = opts.extraPackages ?? [];
  for (const p of extra) {
    if (!PACKAGE_RE.test(p)) throw new Error(`cloudinit: invalid package name ${q(p)}`);
  }
  const pkgs = [...new Set(["git", ...TOOLCHAIN_PACKAGES, ...extra])];

  // git counts as present if the binary exists (a snapshot may ship it outside dpkg).
  const install =
    `missing=""; for p in ${pkgs.join(" ")}; do ` +
    `if [ "$p" = git ]; then command -v git >/dev/null 2>&1 && continue; ` +
    `else dpkg-query -W -f='\${Status}' "$p" 2>/dev/null | grep -q 'ok installed' && continue; fi; ` +
    `missing="$missing $p"; done; ` +
    `if [ -n "$missing" ]; then export DEBIAN_FRONTEND=noninteractive; ` +
    `apt-get update -qq && apt-get install -y -qq $missing; fi`;

  const runcmd = [
    "mkdir -p /var/lib/hatchery",
    install,
    // git-lfs + fnm/hatchery-node (toolchain.ts); not part of the ready check.
    ...toolchainCommands(),
    "git config --system user.name hatchery-worker",
    "git config --system user.email worker@hatchery.invalid",
    "git config --system safe.directory '*'",
    `mkdir -p ${WORK_DIR}`,
    "if command -v docker >/dev/null 2>&1; then systemctl enable --now docker || true; fi",
    // Credential forwarding (forward.ts): helper, gh wrapper, sshd settings.
    ...forwardCommands(),
    ...(opts.tailnet ? tailnetJoinCommands(opts.tailnet) : []),
    `if command -v git >/dev/null 2>&1 && [ -d ${WORK_DIR} ] && [ -x ${WORKDIR_HELPER} ] && ${FORWARD_READY_CHECK}` +
      `${opts.tailnet ? ` && ${TAILNET_READY_CHECK}` : ""}; then touch ${READY_MARKER}; ` +
      `else echo "git missing, ${WORK_DIR}/${WORKDIR_HELPER}/credential forwarding not set up${opts.tailnet ? " or tailnet join failed" : ""}" > ${FAILED_MARKER}; fi`,
  ];
  if (opts.tailnet && !/^[A-Za-z0-9_-]{8,200}$/.test(opts.tailnet.authKey)) {
    throw new Error("cloudinit: tailnet authKey has an unexpected format");
  }

  const lines = [
    "#cloud-config",
    "# hatchery-compute worker",
    "disable_root: false",
    "ssh_pwauth: false",
    // Hetzner gives root an expired password when the server is created without
    // provider ssh_keys; sshd then refuses every non-interactive command with
    // "Your password has expired. Password change required but no TTY".
    "chpasswd:",
    "  expire: false",
    "package_update: false",
    "package_upgrade: false",
    "users:",
    `  - name: ${q("root")}`,
    "    lock_passwd: true",
    "    ssh_authorized_keys:",
    `      - ${q(key)}`,
    "write_files:",
    `  - path: ${q(HOST_ID_FILE)}`,
    `    permissions: ${q("0644")}`,
    `    content: ${q(opts.hostId + "\n")}`,
    `  - path: ${q(WORKDIR_HELPER)}`,
    `    permissions: ${q("0755")}`,
    `    content: ${q(workdirHelperScript())}`,
    `  - path: ${q(NODE_HELPER)}`,
    `    permissions: ${q("0755")}`,
    `    content: ${q(nodeHelperScript())}`,
    ...forwardFiles().flatMap((f) => [
      `  - path: ${q(f.path)}`,
      `    permissions: ${q(f.permissions)}`,
      `    content: ${q(f.content)}`,
    ]),
    ...(opts.tailnet
      ? [`  - path: ${q(TS_KEY_FILE)}`, `    permissions: ${q("0600")}`, `    content: ${q(opts.tailnet.authKey)}`]
      : []),
    "runcmd:",
    ...runcmd.map((c) => `  - ${q(c)}`),
    "",
  ];
  return lines.join("\n");
}

/**
 * Load sample, run by the reaper every cycle. One `key values...` line each:
 *   load <1> <5> <15> | cores <n> | mem <totalMB> <availableMB> |
 *   ssh <SSH sessions running something (not ssh -N), incl. this one> | oom <kernel oom_kill counter> |
 *   work <folder>   (one per directory in /work)
 * Parsed by parseSample() in load.ts; missing lines mean "unknown".
 */
export const SAMPLE_SCRIPT = [
  'read l1 l5 l15 _ < /proc/loadavg && echo "load $l1 $l5 $l15"',
  'echo "cores $(nproc)"',
  "free -m | awk '/^Mem:/{print \"mem\", $2, $7}'",
  // SSH sessions that run something: processes that are no sshd themselves
  // (a shell, an exec'd command, sftp-server, `docker system dial-stdio`) whose
  // parent is a per-connection sshd (sshd / sshd-session, itself the child of an
  // sshd). A port forward (`ssh -N`, the shim's `forward`) opens no session and
  // has no such child, so a forgotten forward does not keep the machine "busy".
  // Requiring an sshd grandparent skips orphans adopted by an sshd running as
  // PID 1 (containers). The sampler counts itself (parse: -1).
  "ps -eo pid=,ppid=,comm= | awk '{ c[$1] = $3; p[$1] = $2 } END { n = 0; for (i in p) if (c[i] !~ /^sshd/ && c[p[i]] ~ /^sshd/ && c[p[p[i]]] ~ /^sshd/) n++; print \"ssh\", n }'",
  "awk '$1==\"oom_kill\"{print \"oom\", $2}' /proc/vmstat 2>/dev/null",
  // "work <folder> [<epoch of last use> <by>]" (WORKDIR_USED, written by hatchery-workdir and exec)
  `[ -d ${WORK_DIR} ] && find ${WORK_DIR} -mindepth 1 -maxdepth 1 -type d ! -name '.*' -printf '%f\\n' 2>/dev/null | while IFS= read -r n; do ` +
    `u="${WORK_DIR}/$n/${WORKDIR_USED}"; if [ -f "$u" ]; then printf 'work %s %s %s\\n' "$n" "$(stat -c %Y "$u")" "$(head -c 64 "$u" | tr -cd 'A-Za-z0-9._-')"; ` +
    `else printf 'work %s\\n' "$n"; fi; done`,
  "exit 0",
].join("\n");

/**
 * Script run on a machine before it is deleted. For every git repo in /work
 * (each /work/<folder>, and /work itself on older machines):
 *
 *  1. "pushed" = every commit a `git push` from the drone ever set a branch to,
 *     read from the branch reflogs (receive-pack logs those updates as "push").
 *     The drone already has these commits and everything behind them.
 *  2. Uncommitted state (changes, untracked files) is committed onto
 *     `hatchery/rescue-<ts>`, branched from HEAD.
 *  3. Every local branch with commits outside "pushed" — the rescue branch, but
 *     also commits an agent made on the machine on main or any other branch —
 *     goes into `<outDir>/<n>.bundle`, created with `--not <pushed>`. So the
 *     bundle holds only what the drone does not have; its prerequisites are
 *     pushed commits, and `git fetch <bundle> ...` in the drone repo works.
 *     A repo with nothing new gets no bundle.
 *
 * Prints one `bundle <path> <folder>` line per bundle ("work" for /work itself).
 * Always exits 0; diagnostics go to stderr. `workDir`/`outDir` exist for tests.
 */
export function rescueScript(ts: string, workDir: string = WORK_DIR, outDir: string = RESCUE_OUT_DIR): string {
  if (!TS_RE.test(ts)) throw new Error(`rescueScript: invalid timestamp ${q(ts)} (allowed: [A-Za-z0-9_-])`);
  const branch = `hatchery/rescue-${ts}`;
  const body = [
    "cd / || exit 0",
    `W=${shellQuote(workDir)}; O=${shellQuote(outDir)}; b=${shellQuote(branch)}; i=0`,
    '[ -d "$W" ] || exit 0',
    "command -v git >/dev/null 2>&1 || exit 0",
    'mkdir -p "$O" || exit 0',
    'g() { git -C "$r" -c user.name=hatchery-worker -c user.email=worker@hatchery.invalid -c commit.gpgsign=false "$@"; }',
    "rescue_repo() {",
    '  r=$1; label=$2; i=$((i + 1))',
    // Nested repos (agent folders inside an old-style /work repo) are rescued on their own.
    '  for d in "$r"/*/; do [ -e "$d.git" ] && [ -d "$r/.git" ] && { mkdir -p "$r/.git/info"; echo "/${d#"$r"/}" >> "$r/.git/info/exclude"; }; done',
    '  pushed=$(for ref in $(g for-each-ref --format="%(refname)" refs/heads); do',
    '    g reflog show --format="%H %gs" "$ref" -- 2>/dev/null; done | awk \'NF == 2 && $2 == "push" {print $1}\' | sort -u)',
    '  if [ -n "$(g status --porcelain --untracked-files=all 2>/dev/null)" ]; then',
    '    if g rev-parse -q --verify HEAD >/dev/null 2>&1; then',
    '      g checkout -q -B "$b" >&2 || { echo "rescue $label: checkout failed" >&2; return 0; }',
    "    else",
    '      g symbolic-ref HEAD "refs/heads/$b" || { echo "rescue $label: symbolic-ref failed" >&2; return 0; }',
    "    fi",
    '    g add -A >&2 || { echo "rescue $label: add failed" >&2; return 0; }',
    `    g commit -q --no-verify -m ${shellQuote(`hatchery rescue ${ts}`)} >&2 || { echo "rescue $label: commit failed" >&2; return 0; }`,
    "  fi",
    '  refs=""',
    '  for ref in $(g for-each-ref --format="%(refname)" refs/heads); do',
    '    n=$(g rev-list --count "$ref" --not $pushed 2>/dev/null) || n=0',
    '    [ "${n:-0}" -gt 0 ] && refs="$refs $ref"',
    "  done",
    '  [ -n "$refs" ] || return 0',
    '  f="$O/$i.bundle"',
    '  if g bundle create "$f" $refs --not $pushed >/dev/null 2>&1; then echo "bundle $f $label"',
    '  else echo "rescue $label: git bundle failed" >&2; fi',
    "}",
    '[ -e "$W/.git" ] && rescue_repo "$W" work',
    'for d in "$W"/*/; do',
    '  d=${d%/}; [ -e "$d/.git" ] || continue',
    '  rescue_repo "$d" "${d##*/}"',
    "done",
    "exit 0",
  ];
  return body.join("\n");
}
