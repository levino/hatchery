/**
 * cloud-init user-data for worker machines, plus the shell scripts the service
 * runs on them over SSH (rescue /work before delete). Code reaches /work by a
 * plain `git push` over SSH from the drone (receive.denyCurrentBranch=updateInstead).
 *
 * The YAML is emitted by hand: every scalar is a JSON string, and JSON strings
 * are valid YAML double-quoted scalars, so no value can break the structure.
 */
import { READY_MARKER, shellQuote } from "./ssh.ts";

const ED25519_RE = /^ssh-ed25519 [A-Za-z0-9+/]+={0,3}( [\x21-\x7e][\x20-\x7e]*)?$/;
const PACKAGE_RE = /^[a-z0-9][a-z0-9.+-]{0,99}$/;
const HOST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const TS_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Mirrors /var/lib/hatchery/ready; failures write this file instead. */
export const FAILED_MARKER = "/var/lib/hatchery/failed";
export const HOST_ID_FILE = "/var/lib/hatchery/host-id";
export const WORK_DIR = "/work";

const q = (s: string): string => JSON.stringify(s);

function validatePublicKey(publicKey: string): string {
  const k = publicKey.trim();
  if (k.includes("\n") || k.includes("\r") || !ED25519_RE.test(k)) {
    throw new Error("cloudinit: publicKey must be a single `ssh-ed25519 <base64> [comment]` line");
  }
  return k;
}

/**
 * User-data for a worker. root may log in with exactly `publicKey`, nothing
 * else (no passwords, no other users). git is installed only if the image lacks
 * it, so a prebuilt snapshot boots without touching apt. The ready marker is
 * written last, and only if setup succeeded; otherwise FAILED_MARKER says why.
 */
export function workerUserData(opts: { publicKey: string; hostId: string; extraPackages?: string[] }): string {
  const key = validatePublicKey(opts.publicKey);
  if (!HOST_ID_RE.test(opts.hostId)) throw new Error(`cloudinit: invalid hostId ${q(opts.hostId)}`);
  const extra = opts.extraPackages ?? [];
  for (const p of extra) {
    if (!PACKAGE_RE.test(p)) throw new Error(`cloudinit: invalid package name ${q(p)}`);
  }
  const pkgs = ["git", ...extra.filter((p) => p !== "git")];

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
    "git config --system user.name hatchery-worker",
    "git config --system user.email worker@hatchery.invalid",
    "git config --system safe.directory '*'",
    `[ -d ${WORK_DIR}/.git ] || git init -q -b main ${WORK_DIR}`,
    `git -C ${WORK_DIR} config receive.denyCurrentBranch updateInstead`,
    "if command -v docker >/dev/null 2>&1; then systemctl enable --now docker || true; fi",
    `if command -v git >/dev/null 2>&1 && [ -d ${WORK_DIR}/.git ]; then touch ${READY_MARKER}; ` +
      `else echo "git missing or ${WORK_DIR} not initialised" > ${FAILED_MARKER}; fi`,
  ];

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
    "runcmd:",
    ...runcmd.map((c) => `  - ${q(c)}`),
    "",
  ];
  return lines.join("\n");
}

/**
 * Script run on a machine before it is deleted. If /work holds anything not
 * already on a remote-tracking ref (uncommitted changes, untracked files, or
 * local commits), it commits everything onto `hatchery/rescue-<ts>` (created
 * from HEAD, or as the first commit of an empty repo) and prints that branch
 * name as the only stdout line. Prints nothing if there is nothing to save.
 * Always exits 0; diagnostics go to stderr. `workDir` exists for tests.
 */
export function rescueScript(ts: string, workDir: string = WORK_DIR): string {
  if (!TS_RE.test(ts)) throw new Error(`rescueScript: invalid timestamp ${q(ts)} (allowed: [A-Za-z0-9_-])`);
  const branch = `hatchery/rescue-${ts}`;
  const body = [
    "cd / || exit 0",
    `W=${shellQuote(workDir)}; b=${shellQuote(branch)}`,
    '[ -d "$W/.git" ] || exit 0',
    "command -v git >/dev/null 2>&1 || exit 0",
    'g() { git -C "$W" -c user.name=hatchery-worker -c user.email=worker@hatchery.invalid -c commit.gpgsign=false "$@"; }',
    "has_head=0; g rev-parse -q --verify HEAD >/dev/null 2>&1 && has_head=1",
    'dirty=0; [ -n "$(g status --porcelain --untracked-files=all 2>/dev/null)" ] && dirty=1',
    'if [ "$dirty" = 0 ]; then',
    '  [ "$has_head" = 1 ] || exit 0',
    // Nothing uncommitted: only worth saving if HEAD is not on any remote-tracking ref.
    '  [ -n "$(g for-each-ref --contains HEAD --format=x refs/remotes 2>/dev/null | head -n1)" ] && exit 0',
    "fi",
    'if [ "$has_head" = 1 ]; then',
    '  g checkout -q -B "$b" >&2 || { echo "rescue: checkout failed" >&2; exit 0; }',
    "else",
    '  g symbolic-ref HEAD "refs/heads/$b" || { echo "rescue: symbolic-ref failed" >&2; exit 0; }',
    "fi",
    'if [ "$dirty" = 1 ]; then',
    '  g add -A >&2 || { echo "rescue: add failed" >&2; exit 0; }',
    `  g commit -q --no-verify -m ${shellQuote(`hatchery rescue ${ts}`)} >&2 || { echo "rescue: commit failed" >&2; exit 0; }`,
    "fi",
    'g rev-parse -q --verify "refs/heads/$b" >/dev/null 2>&1 && echo "$b"',
    "exit 0",
  ];
  return body.join("\n");
}
