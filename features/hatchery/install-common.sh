#!/bin/sh
# Pieces shared by the hatchery devcontainer feature (install.sh) and the
# environment image (images/env/Dockerfile). Run as root at build time.
# Expects git (and optionally gh, npm/claude) to be installed already.
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"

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
install -m 755 "$HERE/git-credential-hatchery" /usr/local/bin/git-credential-hatchery
git config --system credential.https://github.com.helper /usr/local/bin/git-credential-hatchery
# git only sends path=<org>/<repo> to the helper with useHttpPath; without it
# every repo outside the default org gets the wrong token (issue #1).
git config --system credential.https://github.com.useHttpPath true
git config --system url."https://github.com/".insteadOf "git@github.com:"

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
# Stdio MCP server that lets the drone rent and manage its own servers, through the per-drone
# compute.sock (docs/compute.mdx), plus the skill that tells the agent when and
# how. Registered with Claude Code in post-start, and only when the host has
# compute enabled (i.e. the socket exists).
install -m 755 "$HERE/hatchery-compute-mcp.mjs" /usr/local/bin/hatchery-compute-mcp
install -d -m 755 /usr/local/share/hatchery/skills/hatchery-compute
install -m 644 "$HERE/skills/hatchery-compute/SKILL.md" /usr/local/share/hatchery/skills/hatchery-compute/SKILL.md


# --- devices.ios: ssh ios-dev, the macOS VM (docs/devices.mdx) ---
# hatchery-ios gets a short-lived certificate for an ephemeral key from the
# drone's devices.sock (the host creates it only for drones with iOS enabled:
# hatchery devices enable <drone> ios) and is the ProxyCommand through it. No
# long-lived VM key in the drone. Without the socket it says so.
install -m 755 "$HERE/hatchery-ios.mjs" /usr/local/bin/hatchery-ios
install -d -m 755 /etc/ssh/ssh_config.d
install -m 644 "$HERE/hatchery-ios.ssh_config" /etc/ssh/ssh_config.d/hatchery-ios.conf
# Debian's /etc/ssh/ssh_config includes ssh_config.d; make sure ours is read.
if [ -f /etc/ssh/ssh_config ] && ! grep -Eq '^[[:space:]]*Include[[:space:]]+/etc/ssh/ssh_config\.d/' /etc/ssh/ssh_config; then
  { echo "Include /etc/ssh/ssh_config.d/*.conf"; cat /etc/ssh/ssh_config; } > /etc/ssh/ssh_config.hatchery-tmp && mv /etc/ssh/ssh_config.hatchery-tmp /etc/ssh/ssh_config
fi
# Leftovers of earlier designs: per-drone keys (1.16), the socket-run client (never released).
rm -f /usr/local/bin/hatchery-devices-setup /etc/ssh/ssh_config.d/hatchery-devices.conf /usr/local/bin/hatchery-sim
