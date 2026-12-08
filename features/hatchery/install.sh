#!/bin/sh
set -e

# Set CLAUDE_CONFIG_DIR for all sessions. This points at the bind-mounted
# worktrees dir so Claude Code's config (incl. its global CLAUDE.md) is
# persistent across rebuilds. The fallback CLAUDE.md is written at runtime by
# the postStartCommand below (build-time writes would be shadowed by the mount).
echo 'export CLAUDE_CONFIG_DIR=/workspaces/worktrees/.claude' > /etc/profile.d/claude-config.sh
echo CLAUDE_CONFIG_DIR=/workspaces/worktrees/.claude >> /etc/environment

# --- token fetch (GitHub) ---
# Prints a token, or the creds-service's reason (e.g. a 403 for a repo the
# drone is not connected to) on stderr and exits 1.
cat > /usr/local/bin/hatchery-token <<'TOKEN'
#!/bin/sh
OUT=$(curl -s -w ' %{http_code}' --unix-socket /var/run/hatchery-sockets/creds.sock "http://localhost/token${1:+?$1}") || {
  echo "hatchery: cannot reach the creds socket (is hatchery-creds running?)" >&2
  exit 1
}
CODE=${OUT##* }
BODY=${OUT% *}
if [ "$CODE" = "200" ] && [ -n "$BODY" ]; then
  printf '%s' "$BODY"
else
  echo "hatchery: no GitHub token (HTTP $CODE): $BODY" >&2
  exit 1
fi
TOKEN
chmod +x /usr/local/bin/hatchery-token

# --- git credential helper (GitHub) ---
install -m 755 "$(dirname "$0")/git-credential-hatchery" /usr/local/bin/git-credential-hatchery
git config --system credential.https://github.com.helper /usr/local/bin/git-credential-hatchery
# git only sends path=<org>/<repo> to the helper with useHttpPath; without it
# every repo outside the default org gets the wrong token (issue #1).
git config --system credential.https://github.com.useHttpPath true
git config --system url."https://github.com/".insteadOf "git@github.com:"

# --- git credential helper (Forgejo) ---
# Reads fake token from file (persisted by postStartCommand)
cat > /usr/local/bin/git-credential-hatchery-forgejo <<'CRED'
#!/bin/sh
case "$1" in
  get)
    TOKEN_FILE="/var/run/hatchery-sockets/.forgejo-token"
    [ -f "$TOKEN_FILE" ] || exit 1
    T=$(cat "$TOKEN_FILE")
    [ -z "$T" ] && exit 1
    echo "protocol=http"
    echo "host=localhost:9998"
    echo "username=hatchery"
    echo "password=$T"
    ;;
esac
CRED
chmod +x /usr/local/bin/git-credential-hatchery-forgejo

# --- gh wrapper ---
if command -v gh >/dev/null 2>&1; then
  GH_REAL=$(command -v gh)
  cp "$GH_REAL" /usr/bin/gh-real
  cat > /usr/local/bin/gh <<'GH'
#!/bin/sh
# Detect target org from --repo/-R flag or git remote
ORG=""
PREV=""
for arg in "$@"; do
  case "$PREV" in
    --repo|-R)
      ORG="${arg%%/*}"
      ;;
  esac
  PREV="$arg"
done
if [ -z "$ORG" ]; then
  REMOTE=$(git remote get-url origin 2>/dev/null)
  case "$REMOTE" in
    https://github.com/*)
      REPO_PATH="${REMOTE#https://github.com/}"
      ORG="${REPO_PATH%%/*}"
      ;;
  esac
fi
if GH_TOKEN=$(/usr/local/bin/hatchery-token ${ORG:+"org=${ORG}"}); then
  export GH_TOKEN
else
  unset GH_TOKEN
fi
exec /usr/bin/gh-real "$@"
GH
  chmod +x /usr/local/bin/gh
fi

# --- tea CLI wrapper (Forgejo) ---
cat > /usr/local/bin/tea-hatchery-wrapper <<'TEA'
#!/bin/sh
TOKEN_FILE="/var/run/hatchery-sockets/.forgejo-token"
if [ -f "$TOKEN_FILE" ]; then
  export GITEA_URL="http://localhost:9998"
  export GITEA_TOKEN=$(cat "$TOKEN_FILE")
fi
# Find real tea binary
REAL_TEA=""
for p in /usr/bin/tea /usr/local/bin/tea-real; do
  [ -x "$p" ] && REAL_TEA="$p" && break
done
[ -z "$REAL_TEA" ] && echo "tea not found" && exit 1
exec "$REAL_TEA" "$@"
TEA
chmod +x /usr/local/bin/tea-hatchery-wrapper

# --- socat for TCP→Unix socket bridge (Forgejo) ---
apt-get update -qq && apt-get install -y -qq socat mosh locales > /dev/null 2>&1
sed -i 's/# en_US.UTF-8 UTF-8/en_US.UTF-8 UTF-8/' /etc/locale.gen && locale-gen > /dev/null 2>&1
echo 'LANG=en_US.UTF-8' > /etc/default/locale
echo 'export LANG=en_US.UTF-8' >> /etc/profile.d/locale.sh

# --- developer tools: zellij (terminal multiplexer) + Claude Code ---
# Installed system-wide so they're on PATH for every SSH/zellij session.
# Failures are non-fatal (|| echo) so a release/registry hiccup never aborts the drone build.
case "$(uname -m)" in
  x86_64) ZJ_ARCH=x86_64 ;;
  aarch64|arm64) ZJ_ARCH=aarch64 ;;
  *) ZJ_ARCH="" ;;
esac
if [ -n "$ZJ_ARCH" ]; then
  ( curl -fsSL -o /tmp/zellij.tgz "https://github.com/zellij-org/zellij/releases/latest/download/zellij-${ZJ_ARCH}-unknown-linux-musl.tar.gz" \
    && tar -xzf /tmp/zellij.tgz -C /usr/local/bin zellij \
    && chmod +x /usr/local/bin/zellij \
    && rm -f /tmp/zellij.tgz ) || echo "WARNING: zellij install failed"
fi
if command -v npm >/dev/null 2>&1; then
  if npm install -g @anthropic-ai/claude-code; then
    # npm's global prefix is /usr/local/share/npm-global, which only reaches PATH
    # via /etc/profile.d — and Debian's /etc/zsh/zprofile never sources that. The
    # drones run zsh, so link the binary where every shell type already looks.
    CLAUDE_BIN="$(npm prefix -g)/bin/claude"
    [ -x "$CLAUDE_BIN" ] && ln -sf "$CLAUDE_BIN" /usr/local/bin/claude
  else
    echo "WARNING: Claude Code install failed"
  fi
else
  echo "WARNING: no npm in this image — Claude Code not installed"
fi

# --- Claude Code auth: inference-only token, never an account login ---
# Unless the host opts this drone into a full login: `hatchery claude-auth
# <drone> login` writes /etc/hatchery-claude-auth and drops the managed setting
# below. The env script and connect-claude stand down when that file says login.
# A drone gets model access from a `claude setup-token` token, which carries
# only the OAuth scope user:inference — no connectors, no profile, no
# sessions — and that limit is enforced by Anthropic, not by the drone.
# connect-claude keeps the token on tmpfs (/dev/shm: never on disk, gone when
# the drone stops), and every shell exports it as CLAUDE_CODE_OAUTH_TOKEN, and a claude shell
# function re-reads it per call so already-open shells pick it up too.
# A full `/login` would instead write a full-scope login into the bind-mounted
# CLAUDE_CONFIG_DIR, i.e. onto the host, persistently.
mkdir -p /etc/claude-code/managed-settings.d
# Belt and braces: even if someone does /login, no claude.ai connectors load.
echo '{ "disableClaudeAiConnectors": true }' > /etc/claude-code/managed-settings.d/50-hatchery.json

cat > /etc/hatchery-claude-env.sh <<'ENV'
# Export this drone's inference-only Claude token, if connect-claude has run.
# Shells that started before connect-claude never re-source this file, so the
# claude function below re-reads the tmpfs token on every invocation.
_hatchery_claude_token() {
  [ -r "/dev/shm/hatchery-claude-$(id -u)/token" ] \
    && [ "$(cat /etc/hatchery-claude-auth 2>/dev/null)" != login ] \
    && cat "/dev/shm/hatchery-claude-$(id -u)/token"
}
claude() {
  _hatchery_t=$(_hatchery_claude_token 2>/dev/null)
  if [ -n "$_hatchery_t" ]; then
    CLAUDE_CODE_OAUTH_TOKEN=$_hatchery_t command claude "$@"
  else
    command claude "$@"
  fi
  _hatchery_rc=$?
  unset _hatchery_t
  return $_hatchery_rc
}
_hatchery_t=$(_hatchery_claude_token 2>/dev/null)
if [ -n "$_hatchery_t" ]; then
  CLAUDE_CODE_OAUTH_TOKEN=$_hatchery_t
  export CLAUDE_CODE_OAUTH_TOKEN
fi
unset _hatchery_t
ENV
ln -sf /etc/hatchery-claude-env.sh /etc/profile.d/hatchery-claude.sh
# Debian's zsh never reads /etc/profile.d (see above): zshenv covers every zsh,
# bash.bashrc covers interactive non-login bash.
[ -d /etc/zsh ] && touch /etc/zsh/zshenv
for rc in /etc/zsh/zshenv /etc/bash.bashrc; do
  [ -f "$rc" ] || continue
  grep -q hatchery-claude-env "$rc" \
    || echo '[ -r /etc/hatchery-claude-env.sh ] && . /etc/hatchery-claude-env.sh' >> "$rc"
done

cat > /usr/local/bin/connect-claude <<'CONNECT'
#!/bin/bash
# connect-claude — give this drone model access with an inference-only token.
#   connect-claude               run `claude setup-token`, store the token
#   connect-claude --status      show whether a token is stored, and its age
#   connect-claude --disconnect  forget the token
set -e
DIR="/dev/shm/hatchery-claude-$(id -u)"
TOKEN_FILE="$DIR/token"

case "${1:-}" in
  --status)
    if [ -r "$TOKEN_FILE" ]; then
      echo "Connected. Token stored $(cat "$DIR/created" 2>/dev/null || echo '?'); valid for one year from then."
      exit 0
    fi
    echo "Not connected. Run: connect-claude"
    exit 1
    ;;
  --disconnect)
    rm -rf "$DIR"
    echo "Token forgotten. New shells won't have it; in this one: unset CLAUDE_CODE_OAUTH_TOKEN"
    echo "It is still valid at Anthropic until it expires or you revoke it."
    exit 0
    ;;
  "") ;;
  *)
    echo "usage: connect-claude [--status|--disconnect]" >&2
    exit 2
    ;;
esac

if [ "$(cat /etc/hatchery-claude-auth 2>/dev/null)" = login ]; then
  echo "This drone is set to log in with your Claude account: run claude, then /login." >&2
  echo "Back to the inference-only token: 'hatchery claude-auth <drone> token' on the host." >&2
  exit 1
fi

command -v claude >/dev/null 2>&1 || { echo "Claude Code is not installed in this drone." >&2; exit 1; }

CREDS="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/.credentials.json"
if [ -f "$CREDS" ]; then
  echo "WARNING: a full account login is stored at $CREDS (connectors, profile, refresh token)."
  echo "         Revoke it: run 'env -u CLAUDE_CODE_OAUTH_TOKEN claude', type /logout, then check the file is gone."
  echo
fi

cat <<'EOF'
Running `claude setup-token`. Open the link, approve, and paste the code back.
The consent page should ask for model access only. If it asks for connectors
or your profile, abort with Ctrl+C: that is a full login, not an
inference-only token.

EOF
umask 077
mkdir -p "$DIR"
chmod 700 "$DIR"
LOG="$DIR/setup-token.log"
export DONE="$DIR/setup-token.done"
rm -f "$DONE"
trap 'rm -f "$LOG" "$DONE"; stty echo 2>/dev/null || true' EXIT
trap 'echo; echo "Aborted, nothing stored."; exit 130' INT TERM
# setup-token only prints the token, it stores nothing. Record the session on
# tmpfs and read the token from it, so it isn't pasted a second time (people
# paste the login code again by mistake).
# setup-token ignores Ctrl+C, and `script` would put the terminal in raw mode,
# so there was no way out. Feed it line by line from the terminal in cooked
# mode instead: Ctrl+C stays a signal, and Enter is sent as the \r it expects.
while [ ! -e "$DONE" ]; do
  if IFS= read -r -t 1 line; then printf '%s\r' "$line"; fi
done < /dev/tty \
  | script -q -e -c 'env -u CLAUDE_CODE_OAUTH_TOKEN claude setup-token; touch "$DONE"' "$LOG"
# Strip escape sequences, then join the token's wrapped lines up to the next
# blank line or the "Store this token securely" hint that follows it.
TOKEN=$(sed 's/\x1b\[[0-9;?]*[A-Za-z~]//g; s/\x1b[]()][^\x07\x1b]*//g; s/\r//g' "$LOG" \
  | awk '/sk-ant-oat/ { t = 1; sub(/.*sk-ant-oat/, "sk-ant-oat") } t && /^[[:space:]]*$/ { exit } t && /Store this token/ { sub(/Store this token.*/, ""); gsub(/[[:space:]]/, ""); printf "%s", $0; exit } t { gsub(/[[:space:]]/, ""); printf "%s", $0 }' \
  | tr -cd 'A-Za-z0-9_-')
rm -f "$LOG"

if [ "${#TOKEN}" -lt 80 ]; then
  echo
  echo "Could not read the token from the output."
  printf 'Paste the token it printed, sk-ant-oat... (input hidden): '
  stty -echo 2>/dev/null || true
  IFS= read -r TOKEN || true
  stty echo 2>/dev/null || true
  echo
  # Drop bracketed-paste markers, arrow keys and whitespace, and the
  # "Store this token securely..." hint if it was copied along.
  TOKEN=$(printf '%s' "$TOKEN" | sed 's/\x1b\[[0-9;?]*[A-Za-z~]//g' | tr -d '[:space:]' \
    | sed 's/Storethistoken.*//' | tr -cd 'A-Za-z0-9_-')
fi
case "$TOKEN" in
  sk-ant-oat*) ;;
  *) echo "That is not a setup-token token (sk-ant-oat...), nothing stored." >&2; exit 1 ;;
esac

printf '%s' "$TOKEN" > "$TOKEN_FILE"
date -u +%Y-%m-%d > "$DIR/created"

echo "Stored in RAM ($TOKEN_FILE). Every shell, including ones already open, uses it"
echo "automatically when you run claude; no need to source anything."
echo "It is gone when the drone stops; run connect-claude again after unburrow."
CONNECT
chmod +x /usr/local/bin/connect-claude

# --- hatchery-compute MCP ---
# Stdio MCP server for the drone's shared work machine, through the per-drone
# compute.sock (docs/compute.mdx), plus the skill that tells the agent when and
# how. Registered with Claude Code in post-start, and only when the host has
# compute enabled (i.e. the socket exists).
install -m 755 "$(dirname "$0")/hatchery-compute-mcp.mjs" /usr/local/bin/hatchery-compute-mcp
install -d -m 755 /usr/local/share/hatchery/skills/hatchery-compute
install -m 644 "$(dirname "$0")/skills/hatchery-compute/SKILL.md" /usr/local/share/hatchery/skills/hatchery-compute/SKILL.md

# --- SSHD: disable password authentication ---
echo "PasswordAuthentication no" >> /etc/ssh/sshd_config
echo "KbdInteractiveAuthentication no" >> /etc/ssh/sshd_config

# --- postStartCommand entrypoint ---
cat > /usr/local/bin/hatchery-post-start <<'POST'
#!/bin/sh
# Note: no set -e — individual steps log errors but never abort the drone setup.

# Install global SSH host key (shared across all drones, never changes)
GLOBAL_HOST_KEY="/var/run/hatchery-host-key"
if [ -f "$GLOBAL_HOST_KEY" ]; then
  sudo cp "$GLOBAL_HOST_KEY" /etc/ssh/ssh_host_ed25519_key || true
  sudo ssh-keygen -y -f "$GLOBAL_HOST_KEY" | sudo tee /etc/ssh/ssh_host_ed25519_key.pub > /dev/null || true
  sudo chmod 600 /etc/ssh/ssh_host_ed25519_key || true
  sudo chmod 644 /etc/ssh/ssh_host_ed25519_key.pub || true
  sudo pkill -HUP sshd || true
fi

# SSH keys from GitHub
if [ -n "$HATCHERY_GITHUB_USER" ]; then
  USER_HOME=$(getent passwd 1000 | cut -d: -f6)
  mkdir -p "$USER_HOME/.ssh"
  chmod 700 "$USER_HOME/.ssh"
  curl -fsSL "https://github.com/${HATCHERY_GITHUB_USER}.keys" >> "$USER_HOME/.ssh/authorized_keys" || true
  chmod 600 "$USER_HOME/.ssh/authorized_keys" || true
  chown -R 1000:1000 "$USER_HOME/.ssh" || true
fi

# Fallback Claude Code instructions — written at runtime into $CLAUDE_CONFIG_DIR
# (/workspaces/worktrees/.claude, bind-mounted → persistent). Only created if nothing
# is there yet, so a dotfiles-provided CLAUDE.md always wins. (Build-time writes here
# would be shadowed by the worktrees mount, which is why this lives in postStart.)
CLAUDE_DIR="/workspaces/worktrees/.claude"
if [ ! -f "$CLAUDE_DIR/CLAUDE.md" ]; then
  mkdir -p "$CLAUDE_DIR"
  cat > "$CLAUDE_DIR/CLAUDE.md" <<'CLAUDEMD'
# Hatchery Dev Environment

You are running inside a Hatchery drone — a devcontainer managed by Hatchery.

## How credentials work

- Git and GitHub credentials are provided automatically by the **hatchery credential helper**
- The credential helper fetches short-lived tokens from a Unix socket at `/var/run/hatchery-sockets/creds.sock`
- The `gh` CLI is wrapped to automatically use these tokens
- Tokens are scoped to specific repositories via a GitHub App installation; the helper requests a token per repo (`credential.useHttpPath=true`), so repos in several orgs work as long as the drone is connected to them
- Repos outside the drone's connected list are refused (HTTP 403); don't work around it

## Critical Rules

- NEVER run `gh auth login`, `gh auth setup-git`, or any `gh auth` commands
- NEVER hardcode tokens or credentials in `.git/config`, `.gitconfig`, or anywhere else
- NEVER modify git credential helper configuration (`git config credential.*`)
- NEVER store tokens in environment variables or files

## Which repos you can reach

Tokens only cover the GitHub repos connected to this drone (its own repo plus any added with
`hatchery repo connect`). The `gh` wrapper picks the org from `--repo`/`-R` or from the `git remote`
of your current directory; use `gh` normally with `--repo org/repo` and do NOT set `GH_TOKEN`
manually. git clone/push/pull works automatically for connected repos.

## When access is denied

A request for a repo that is not connected is refused with an explanation on stderr
(`hatchery: no GitHub token (HTTP 403): ...`). If you need such a repo:

1. Do NOT try to work around it — no token hardcoding, no `gh auth`, no other credentials.
2. Tell the user to run on the hatchery host: `hatchery repo connect <this-drone-repo> <org/repo>`
   (with `--github` if this drone lives on Forgejo).

If the repo is connected but GitHub still refuses (404, "Resource not accessible by integration"),
the hatchery GitHub App is not installed on that repo/org or lacks the permission. Tell the user;
do not work around it.

## Claude auth

This drone talks to the model with an inference-only token (`CLAUDE_CODE_OAUTH_TOKEN`, set up with
`connect-claude`). NEVER run `/login` or ask the user to approve a Claude login link — that would
give the drone the user's whole account. If the token is missing, tell the user to run `connect-claude`.

## hatchery-compute

If the host enabled it, the drone has one shared **work machine** (`hatchery-compute` MCP tools:
`list`, `create`, `exec`, `resize`, `host_status`, `offers`, `destroy`). Edit code here; install
dependencies, build and test there, each agent in its own `/work/<agent>`
(`git push <sshAlias>:/work/<agent> HEAD:main`, `git fetch` back promptly). Don't run
`pnpm install`/`cargo build`/heavy suites in the drone. Follow the `hatchery-compute` skill:
`list` first, don't destroy the shared machine, resize only when `upgradeSuggested`, and on a limit
refusal (HTTP 403) stop and ask — never work around it or copy credentials onto a machine.
CLAUDEMD
  chown -R 1000:1000 "$CLAUDE_DIR" 2>/dev/null || true
fi

# hatchery-compute: register the MCP server (user scope) and install the skill,
# only if the host enabled compute for this drone. Idempotent; never fatal.
if [ -e /var/run/hatchery-sockets/compute.sock ]; then
  export CLAUDE_CONFIG_DIR="${CLAUDE_CONFIG_DIR:-/workspaces/worktrees/.claude}"
  if command -v claude >/dev/null 2>&1; then
    claude mcp get hatchery-compute >/dev/null 2>&1 \
      || claude mcp add --scope user hatchery-compute -- /usr/local/bin/hatchery-compute-mcp >/dev/null 2>&1 \
      || echo "WARNING: could not register the hatchery-compute MCP server"
  fi
  # The skill is ours: overwrite, so feature updates reach existing drones.
  mkdir -p "$CLAUDE_CONFIG_DIR/skills/hatchery-compute" \
    && cp /usr/local/share/hatchery/skills/hatchery-compute/SKILL.md "$CLAUDE_CONFIG_DIR/skills/hatchery-compute/SKILL.md" \
    || echo "WARNING: could not install the hatchery-compute skill"
fi

# Ensure a fallback DNS is present so tailscale up can resolve the Headscale hostname
# even when 100.100.100.100 (Tailscale MagicDNS) is the primary nameserver and offline.
if grep -q "^nameserver 100.100.100.100" /etc/resolv.conf 2>/dev/null; then
  if ! grep -q "^nameserver 1.1.1.1" /etc/resolv.conf 2>/dev/null; then
    cp /etc/resolv.conf /tmp/resolv.conf.new
    echo "nameserver 1.1.1.1" >> /tmp/resolv.conf.new
    sudo cp /tmp/resolv.conf.new /etc/resolv.conf || true
  fi
fi

# Tailscale / Headscale join
# We persist the machine state in the socket dir so that after slay+respawn
# Headscale sees the same machine key and keeps the hostname (no random suffix).
if [ -n "$HATCHERY_TS_AUTH_KEY" ]; then
  TAILSCALE_CACHE="/var/run/hatchery-sockets/.tailscale"

  if [ -d "$TAILSCALE_CACHE" ] && [ "$(ls -A "$TAILSCALE_CACHE" 2>/dev/null)" ]; then
    # Restore persisted state: stop daemon, replace state, restart daemon
    sudo pkill tailscaled 2>/dev/null || true
    sleep 1
    sudo cp -a "$TAILSCALE_CACHE/." /var/lib/tailscale/
    sudo chown -R root:root /var/lib/tailscale/
    sudo mkdir -p /var/run/tailscale
    nohup sudo tailscaled \
      --state=/var/lib/tailscale/tailscaled.state \
      --socket=/var/run/tailscale/tailscaled.sock \
      >/tmp/tailscaled.log 2>&1 &
    sleep 2
  fi

  sudo tailscale up \
    --login-server="$HATCHERY_TS_LOGIN_SERVER" \
    --authkey="$HATCHERY_TS_AUTH_KEY" \
    --hostname="$HATCHERY_TS_HOSTNAME" || echo "WARNING: tailscale up failed — drone may not be reachable via Tailscale"

  # Re-apply DNS fallback: tailscale up rewrites /etc/resolv.conf with only
  # 100.100.100.100, losing any prior fallback. Always ensure 1.1.1.1 is present.
  if ! grep -q "^nameserver 1.1.1.1" /etc/resolv.conf 2>/dev/null; then
    echo "nameserver 1.1.1.1" | sudo tee -a /etc/resolv.conf >/dev/null || true
  fi

  # Tailscale's ts-input chain drops all inbound tailnet traffic (100.64.0.0/10) by default.
  # Poll until the chain appears (tailscaled adds it asynchronously after tailscale up).
  # Then insert an ACCEPT rule before the DROP so peers can reach SSH on port 2222.
  for _i in $(seq 1 15); do
    RULE_NUM=$(iptables -L ts-input -n --line-numbers 2>/dev/null | awk '/DROP.*100\.64\.0\.0\/10/{print $1; exit}')
    [ -n "$RULE_NUM" ] && break
    sleep 1
  done
  if [ -n "$RULE_NUM" ]; then
    iptables -I ts-input "$RULE_NUM" -p tcp --dport 2222 -s 100.64.0.0/10 -j ACCEPT 2>/dev/null || true
  fi

  # Persist state for next spawn (socket dir is bind-mounted from host, survives slay)
  mkdir -p "$TAILSCALE_CACHE" || true
  sudo cp -a /var/lib/tailscale/. "$TAILSCALE_CACHE/" || true
  sudo chown -R 1000:1000 "$TAILSCALE_CACHE/" || true
fi

# --- KVM access ---
# /dev/kvm is only present when the host had it and spawn.ts passed it through.
# It is root:kvm 0660 on the host and the numeric gid differs per host, so
# resolve it at runtime and put the container user into a group with that gid.
if [ -e /dev/kvm ]; then
  KVM_GID=$(stat -c %g /dev/kvm 2>/dev/null)
  KVM_USER=$(getent passwd 1000 | cut -d: -f1)
  if [ -n "$KVM_GID" ] && [ -n "$KVM_USER" ]; then
    KVM_GROUP=$(getent group "$KVM_GID" | cut -d: -f1)
    if [ -z "$KVM_GROUP" ]; then
      # No group owns that gid yet; prefer the name "kvm" unless it is taken.
      KVM_GROUP=kvm
      getent group kvm >/dev/null 2>&1 && KVM_GROUP="kvm$KVM_GID"
      sudo groupadd -g "$KVM_GID" "$KVM_GROUP" || true
      KVM_GROUP=$(getent group "$KVM_GID" | cut -d: -f1)
    fi
    # usermod -aG is a no-op when the user is already a member.
    [ -n "$KVM_GROUP" ] && sudo usermod -aG "$KVM_GROUP" "$KVM_USER" || true
  fi
fi

# --- Forgejo provider setup ---
if [ "$HATCHERY_PROVIDER" = "forgejo" ] && [ -n "$HATCHERY_FORGEJO_HOST" ]; then
  # Persist fake token to file so credential helper and tea wrapper can read it
  echo -n "$HATCHERY_FORGEJO_FAKE_TOKEN" > /var/run/hatchery-sockets/.forgejo-token
  chmod 644 /var/run/hatchery-sockets/.forgejo-token

  # Persist env vars for SSH sessions
  sudo tee /etc/profile.d/hatchery-forgejo.sh > /dev/null <<ENVEOF
export HATCHERY_PROVIDER=forgejo
export HATCHERY_FORGEJO_HOST=${HATCHERY_FORGEJO_HOST}
export HATCHERY_FORGEJO_FAKE_TOKEN=${HATCHERY_FORGEJO_FAKE_TOKEN}
export HATCHERY_FORGEJO_SSH_PORT=${HATCHERY_FORGEJO_SSH_PORT:-22}
ENVEOF

  # Start TCP→Unix socket bridge for the proxy, unless one is already up.
  # hatchery-creds starts the same bridge whenever it (re)creates the proxy
  # socket, because this script does not run on a plain container restart --
  # see ensureForgejoBridge() in src/docker.ts. Either side may get here
  # first, so both check. The bracket in "[9]998" stops pgrep from matching
  # the shell that carries the pattern.
  if ! pgrep -f "socat.*TCP-LISTEN:[9]998" > /dev/null 2>&1; then
    nohup socat TCP-LISTEN:9998,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/var/run/hatchery-sockets/proxy.sock > /tmp/hatchery-bridge.log 2>&1 &
  fi

  # Configure git credential helper for the proxy
  sudo git config --system credential.http://localhost:9998.helper /usr/local/bin/git-credential-hatchery-forgejo

  # URL rewrites: redirect every Forgejo URL form to the local proxy.
  # Drones have no SSH key for Forgejo, so an ssh:// remote — which is what
  # Forgejo's clone button hands out — must be rewritten too, including the
  # instance's SSH port (Forgejo is rarely on 22 behind a reverse proxy).
  # Unset first to be idempotent (this script reruns on every devcontainer up)
  FORGEJO_SSH_PORT="${HATCHERY_FORGEJO_SSH_PORT:-22}"
  sudo git config --system --unset-all "url.http://localhost:9998/.insteadOf" 2>/dev/null || true
  sudo git config --system "url.http://localhost:9998/.insteadOf" "https://${HATCHERY_FORGEJO_HOST}/"
  sudo git config --system --add "url.http://localhost:9998/.insteadOf" "http://${HATCHERY_FORGEJO_HOST}/"
  sudo git config --system --add "url.http://localhost:9998/.insteadOf" "git@${HATCHERY_FORGEJO_HOST}:"
  sudo git config --system --add "url.http://localhost:9998/.insteadOf" "ssh://git@${HATCHERY_FORGEJO_HOST}/"
  sudo git config --system --add "url.http://localhost:9998/.insteadOf" "ssh://git@${HATCHERY_FORGEJO_HOST}:${FORGEJO_SSH_PORT}/"

  # Set up tea wrapper if tea is installed
  if command -v tea >/dev/null 2>&1; then
    TEA_REAL=$(command -v tea)
    cp "$TEA_REAL" /usr/local/bin/tea-real 2>/dev/null || true
    ln -sf /usr/local/bin/tea-hatchery-wrapper "$(dirname "$TEA_REAL")/tea" 2>/dev/null || true
  fi
fi
POST
chmod +x /usr/local/bin/hatchery-post-start
