/**
 * Credential forwarding onto work machines (docs/hatchery-v2.mdx, decision 1b).
 *
 * The environment connects with
 *   ssh -R /run/hatchery/creds-<session>.sock:/var/run/hatchery-sockets/creds-forward.sock
 * (set up by images/env: an ssh wrapper picks a fresh <session> per connection,
 * /etc/ssh/ssh_config.d/hatchery.conf adds the RemoteForward for hc-* hosts).
 * One socket per SSH connection, so concurrent sessions of several agents never
 * replace each other's socket, and one ending leaves the others working.
 *
 * On the machine (this file): git's credential helper for https://github.com
 * asks `hatchery-token`, which tries the forwarded sockets in /run/hatchery,
 * newest first, drops dead ones (session gone: nobody listens any more) and
 * fails with a clear message when there is none. Nothing is written to disk;
 * `gh` is wrapped the same way.
 */

/** Where sshd creates the forwarded sockets on the machine. */
export const FORWARD_DIR = "/run/hatchery";
/** Target of the forward in the env (served by the creds-service, src/creds/server.ts). */
export const ENV_FORWARD_SOCKET = "/var/run/hatchery-sockets/creds-forward.sock";

export const NO_SESSION_MESSAGE =
  "hatchery: no SSH session with credential forwarding. GitHub access on a work machine only exists " +
  "while an ssh connection from the project's hatchery environment is open (ssh hc-<machine> ..., " +
  "which forwards /run/hatchery/creds-<session>.sock). Run git from such a session; do not copy tokens here.";

/**
 * `hatchery-token [repo=org/name | org=org]`: prints a token or explains on stderr.
 * HATCHERY_FORWARD_DIR overrides the socket directory (tests).
 */
export function machineTokenScript(): string {
  return `#!/bin/sh
# hatchery-token: GitHub token through a credential socket forwarded by an SSH
# session from the hatchery environment. Never stores anything.
DIR="\${HATCHERY_FORWARD_DIR:-${FORWARD_DIR}}"
for s in $(ls -t "$DIR"/creds-*.sock 2>/dev/null); do
  [ -S "$s" ] || continue
  sess=\${s##*/creds-}; sess=\${sess%.sock}
  case "$sess" in ""|*[!A-Za-z0-9_-]*) continue ;; esac
  OUT=$(curl -s -m 30 -w ' %{http_code}' --unix-socket "$s" "http://localhost/token?session=$sess\${1:+&$1}")
  rc=$?
  # 7 = nobody listens: that session is over, its socket file is left behind.
  if [ "$rc" -eq 7 ]; then rm -f "$s"; continue; fi
  [ "$rc" -eq 0 ] || continue
  CODE=\${OUT##* }
  BODY=\${OUT% *}
  if [ "$CODE" = "200" ] && [ -n "$BODY" ]; then
    printf '%s' "$BODY"
    exit 0
  fi
  echo "hatchery: no GitHub token (HTTP $CODE): $BODY" >&2
  exit 1
done
echo ${JSON.stringify(NO_SESSION_MESSAGE)} >&2
exit 1
`;
}

/**
 * Same as features/hatchery/git-credential-hatchery (a test keeps them equal):
 * with credential.useHttpPath=true git sends path=<org>/<repo>.git and the
 * token is requested for exactly that repo.
 */
export function machineCredentialHelperScript(): string {
  return `#!/bin/sh
# git credential helper for GitHub. Needs credential.useHttpPath=true so git
# sends path=<org>/<repo>.git; the repo is passed to the creds socket (?repo=)
# so multi-org drones get a token for the right org.
TOKEN_BIN="\${HATCHERY_TOKEN_BIN:-/usr/local/bin/hatchery-token}"
case "$1" in
  get)
    REPO=""
    while IFS= read -r line && [ -n "$line" ]; do
      case "$line" in
        path=*)
          REPO="\${line#path=}"; REPO="\${REPO#/}"
          # keep only org/repo (drop any further segments), strip .git
          ORG="\${REPO%%/*}"; REST="\${REPO#*/}"; REST="\${REST%%/*}"
          if [ "$ORG" != "$REPO" ] && [ -n "$REST" ]; then REPO="$ORG/\${REST%.git}"; else REPO="\${REPO%.git}"; fi
          ;;
      esac
    done
    if [ -n "$REPO" ]; then
      T=$("$TOKEN_BIN" "repo=\${REPO}") || exit 1
    else
      T=$("$TOKEN_BIN") || exit 1
    fi
    echo "protocol=https"
    echo "host=github.com"
    echo "username=x-access-token"
    echo "password=$T"
    ;;
esac
`;
}

/** `gh` on the machine: token for the target org from the forwarded socket, real gh if installed. */
export function machineGhWrapperScript(): string {
  return `#!/bin/sh
# gh wrapper (hatchery): GH_TOKEN from the SSH-forwarded credential socket.
REAL=""
for p in /usr/bin/gh /usr/local/libexec/gh-real; do [ -x "$p" ] && REAL="$p" && break; done
[ -n "$REAL" ] || { echo "gh is not installed on this machine (apt-get install gh), or use gh in the hatchery environment." >&2; exit 127; }
ORG=""
PREV=""
for arg in "$@"; do
  case "$PREV" in --repo|-R) ORG="\${arg%%/*}" ;; esac
  PREV="$arg"
done
if [ -z "$ORG" ]; then
  case "$(git remote get-url origin 2>/dev/null)" in
    https://github.com/*) R="$(git remote get-url origin)"; R="\${R#https://github.com/}"; ORG="\${R%%/*}" ;;
  esac
fi
if GH_TOKEN=$(/usr/local/bin/hatchery-token \${ORG:+"org=\${ORG}"}); then
  export GH_TOKEN
else
  unset GH_TOKEN
fi
exec "$REAL" "$@"
`;
}

export interface MachineFile {
  path: string;
  permissions: string;
  content: string;
}

export const SSHD_FORWARD_CONF = "/etc/ssh/sshd_config.d/50-hatchery-forward.conf";

/** Files the machine needs for forwarding (cloud-init write_files; the e2e test writes them too). */
export function forwardFiles(): MachineFile[] {
  return [
    { path: "/usr/local/bin/hatchery-token", permissions: "0755", content: machineTokenScript() },
    { path: "/usr/local/bin/git-credential-hatchery", permissions: "0755", content: machineCredentialHelperScript() },
    // /usr/local/bin comes before /usr/bin on PATH.
    { path: "/usr/local/bin/gh", permissions: "0755", content: machineGhWrapperScript() },
    {
      path: SSHD_FORWARD_CONF,
      permissions: "0644",
      // A new session with a recycled socket name must be able to bind.
      content: "AllowStreamLocalForwarding yes\nStreamLocalBindUnlink yes\n",
    },
    // /run is a tmpfs: recreate the socket directory on every boot.
    { path: "/etc/tmpfiles.d/hatchery.conf", permissions: "0644", content: `d ${FORWARD_DIR} 0700 root root -\n` },
  ];
}

/** Shell commands after the files are written (cloud-init runcmd). */
export function forwardCommands(): string[] {
  return [
    `mkdir -p -m 700 ${FORWARD_DIR}`,
    "git config --system credential.https://github.com.helper /usr/local/bin/git-credential-hatchery",
    // Without useHttpPath git sends no path and every repo outside the default org gets the wrong token.
    "git config --system credential.https://github.com.useHttpPath true",
    // Agents paste SSH clone URLs; the machine has no GitHub SSH key.
    'git config --system url."https://github.com/".insteadOf "git@github.com:"',
    "systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true",
  ];
}

/** Part of the ready check: forwarding is set up. */
export const FORWARD_READY_CHECK = `[ -x /usr/local/bin/hatchery-token ] && [ -d ${FORWARD_DIR} ]`;
