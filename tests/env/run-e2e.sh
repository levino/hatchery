#!/bin/bash
# End-to-end test of hatchery v2 environments with local containers only:
#
#   headscale (v0.29.3, like production)  fake GitHub API  real creds-service
#   `hatchery env create` (real CLI)  ->  environment container (images/env)
#   sshd "work machine" set up like cloud-init does (src/compute/forward.ts)
#
# Proves: env starts from the image and joins the tailnet with a per-project
# tagged key; creds-service serves its sockets; an agent in the env ssh's to the
# machine and git on the machine gets a token through the forwarded socket;
# scope is enforced; without a session the machine has no credentials;
# concurrent sessions don't break each other; tokens are revoked at session end.
# No real GitHub, Headscale or Hetzner is touched. Everything is removed on exit.
set -euo pipefail
cd "$(dirname "$0")/../.."
REPO="$PWD"
P="hc-e2e-$$"
TMP="$(mktemp -d /tmp/hc-e2e.XXXXXX)"
HOMEDIR="$TMP/home"
SOCKDIR="$HOMEDIR/.hatchery/sockets"
ENV_IMAGE="${HATCHERY_E2E_ENV_IMAGE:-hatchery-env:e2e}"
NODE_IMG="$P-node"
MACHINE_IMG="$P-machine"
HS_IMAGE="headscale/headscale:v0.29.3"
FAILS=0

pass() { echo "  ok   $1"; }
fail() { echo "  FAIL $1"; FAILS=$((FAILS + 1)); }
check() { if ( eval "$2" ); then pass "$1"; else fail "$1"; fi; }

cleanup() {
  if [ -n "${KEEP:-}" ]; then echo "KEEP: $P $TMP"; return; fi
  docker ps -aq --filter "label=hatchery.drone=hatchery-env-e2e" | xargs -r docker rm -f >/dev/null 2>&1 || true
  for c in hs fakegh creds machine cli; do docker rm -f "$P-$c" >/dev/null 2>&1 || true; done
  docker network rm "$P" >/dev/null 2>&1 || true
  docker image rm "$NODE_IMG" "$MACHINE_IMG" >/dev/null 2>&1 || true
  docker run --rm -v "$TMP":/t debian:bookworm-slim rm -rf /t/home /t/cfg /t/hs >/dev/null 2>&1 || true
  rm -rf "$TMP" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

echo "== images"
[ -n "${HATCHERY_E2E_ENV_IMAGE:-}" ] || images/env/build.sh "$ENV_IMAGE" -q >/dev/null
docker build -q -t "$NODE_IMG" - >/dev/null <<'EOF'
FROM node:24-slim
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends openssh-client git ca-certificates >/dev/null && rm -rf /var/lib/apt/lists/*
EOF
docker build -q -t "$MACHINE_IMG" - >/dev/null <<'EOF'
FROM debian:bookworm-slim
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends openssh-server git curl ca-certificates procps >/dev/null \
 && mkdir -p /run/sshd /root/.ssh && chmod 700 /root/.ssh && rm -rf /var/lib/apt/lists/*
EOF

docker network create "$P" >/dev/null
mkdir -p "$TMP/cfg" "$TMP/hs" "$HOMEDIR"

echo "== headscale"
cat > "$TMP/hs/config.yaml" <<'EOF'
server_url: http://hs:8080
listen_addr: 0.0.0.0:8080
metrics_listen_addr: 127.0.0.1:9090
grpc_listen_addr: 127.0.0.1:50443
grpc_allow_insecure: true
noise: { private_key_path: /var/lib/headscale/noise_private.key }
prefixes: { v4: 100.64.0.0/10, v6: "fd7a:115c:a1e0::/48", allocation: sequential }
derp:
  server: { enabled: true, region_id: 999, region_code: test, region_name: Test, stun_listen_addr: "0.0.0.0:3478", private_key_path: /var/lib/headscale/derp_server_private.key, ipv4: 127.0.0.1 }
  urls: []
  auto_update_enabled: false
disable_check_updates: true
database: { type: sqlite, sqlite: { path: /var/lib/headscale/db.sqlite } }
dns: { magic_dns: true, base_domain: hc.test, override_local_dns: false }
policy: { mode: file, path: /etc/headscale/policy.hujson }
log: { level: warn }
EOF
# The policy hatchery prints (`hatchery compute acl e2e`), with admins = the hatchery user.
cat > "$TMP/cfg/config.json" <<'EOF'
{
  "installations": { "e2e-org": "111" },
  "compute": {
    "tailnet": { "enabled": true, "headscaleUrl": "http://hs:8080", "user": "hatchery", "admins": ["hatchery@"] }
  },
  "devices": { "ios": { "enabled": true, "host": "127.0.0.1", "port": 1, "user": "sim" } }
}
EOF
docker run --rm -v "$REPO":/app -v "$TMP/cfg":/cfg -w /cfg -e HOME=/tmp \
  -e HATCHERY_HEADSCALE_AUTH_KEY=unused -e HATCHERY_TAILSCALE_DOMAIN=http://hs:8080 \
  "$NODE_IMG" node --experimental-strip-types /app/src/cli.ts compute acl e2e > "$TMP/hs/policy.hujson"
check "compute acl prints tagOwners for the project" "grep -q '\"tag:hc-e2e\": \\[\"hatchery@\"\\]' $TMP/hs/policy.hujson"
docker run -d --name "$P-hs" --network "$P" --network-alias hs \
  -v "$TMP/hs/config.yaml":/etc/headscale/config.yaml:ro -v "$TMP/hs/policy.hujson":/etc/headscale/policy.hujson:ro \
  "$HS_IMAGE" serve >/dev/null
for i in $(seq 1 30); do docker exec "$P-hs" headscale users list >/dev/null 2>&1 && break; sleep 1; done
docker exec "$P-hs" headscale users create hatchery >/dev/null
HS_API_KEY=$(docker exec "$P-hs" headscale apikeys create -e 1h 2>/dev/null | tail -1)
check "headscale API key" "[ \${#HS_API_KEY} -gt 20 ]"

echo "== fake GitHub + creds-service"
docker run -d --name "$P-fakegh" --network "$P" --network-alias fakegh -v "$REPO/tests/env":/t:ro "$NODE_IMG" node /t/fake-github.mjs >/dev/null
docker run --rm -v "$TMP/cfg":/cfg "$NODE_IMG" node -e '
  const { generateKeyPairSync } = require("crypto");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  require("fs").writeFileSync("/cfg/app.pem", privateKey.export({ type: "pkcs1", format: "pem" }));'
COMMON_ENV=(
  -e HOME="$HOMEDIR" -e HATCHERY_SOCKET_DIR="$SOCKDIR"
  -e HATCHERY_GITHUB_CLIENT_ID=e2e -e HATCHERY_GITHUB_APP_KEY=/cfg/app.pem -e HATCHERY_GITHUB_USER=
  -e HATCHERY_HEADSCALE_AUTH_KEY=unused-shared-key -e HATCHERY_TAILSCALE_DOMAIN=http://hs:8080
  -e HATCHERY_GITHUB_API_URL=http://fakegh:8080
)
MOUNTS=(-v /var/run/docker.sock:/var/run/docker.sock -v "$REPO":/app -v "$TMP/cfg":/cfg -v "$TMP":"$TMP")
mkdir -p "$SOCKDIR"
# Left over from the per-drone-key design (1.16): the service deletes it at start.
mkdir -p "$SOCKDIR/hatchery-env-e2e/devices" && echo old > "$SOCKDIR/hatchery-env-e2e/devices/ios_ed25519"
docker run -d --name "$P-creds" --network "$P" "${MOUNTS[@]}" "${COMMON_ENV[@]}" -w /cfg "$NODE_IMG" \
  node --experimental-strip-types /app/src/creds-service.ts >/dev/null
for i in $(seq 1 30); do [ -S "$SOCKDIR/_management.sock" ] && break; sleep 0.5; done
check "creds-service up" "[ -S $SOCKDIR/_management.sock ]"

echo "== hatchery env create"
cli() {
  docker run --rm --network "$P" "${MOUNTS[@]}" "${COMMON_ENV[@]}" -e HATCHERY_HEADSCALE_API_KEY="$HS_API_KEY" \
    -e HATCHERY_ENV_IMAGE="$ENV_IMAGE" -e HATCHERY_ENV_NETWORK="$P" -w /cfg "$NODE_IMG" \
    node --experimental-strip-types /app/src/cli.ts "$@"
}
T0=$(date +%s)
cli env create e2e --repos e2e-org/allowed,e2e-org/second | tee "$TMP/create.log"
T1=$(date +%s)
echo "  (env create took $((T1 - T0)) s)"
ENV_C=$(docker ps -q --filter label=hatchery.drone=hatchery-env-e2e)
check "env container running" "[ -n '$ENV_C' ]"
check "labels: kind=env, project" "[ \"\$(docker inspect -f '{{index .Config.Labels \"hatchery.kind\"}}/{{index .Config.Labels \"hatchery.project\"}}' $ENV_C)\" = env/e2e ]"
check "no key in the container config" "! docker inspect $ENV_C | grep -q -e hskey -e HATCHERY_TS_AUTH_KEY"
check "projekt.md template, read-only in the env" "docker exec -u node $ENV_C sh -c 'grep -q \"projekt: e2e\" /workspaces/project/projekt.md && ! touch /workspaces/project/projekt.md 2>/dev/null'"
check "repo scope written outside the mounts" "grep -q e2e-org/second $SOCKDIR/hatchery-env-e2e.repos.json"
for i in $(seq 1 20); do [ -S "$SOCKDIR/hatchery-env-e2e/creds-forward.sock" ] && break; sleep 0.5; done
check "creds-service made creds.sock + creds-forward.sock for the env" "docker exec $ENV_C sh -c 'test -S /var/run/hatchery-sockets/creds.sock && test -S /var/run/hatchery-sockets/creds-forward.sock'"
check "CLAUDE.md for agents" "docker exec -u node $ENV_C grep -q 'Do not install dependencies or build here' /workspaces/worktrees/.claude/CLAUDE.md"
check "hatchery-compute skill installed" "docker exec -u node $ENV_C test -f /workspaces/worktrees/.claude/skills/hatchery-compute/SKILL.md"
check "hatchery-compute MCP registered (user scope)" "docker exec -u node $ENV_C sh -c 'grep -q hatchery-compute-mcp /workspaces/worktrees/.claude/.claude.json'"
check "env CLAUDE_CONFIG_DIR in ssh/login shells" "docker exec -u node $ENV_C bash -lc 'test \"\$CLAUDE_CONFIG_DIR\" = /workspaces/worktrees/.claude'"
# devices.ios: opt-in per env; the "VM" (port 1 in the creds container) refuses, but the path
# env → devices.sock → host CA → certificate, and the pipe attempt, are real.
check "devices.ios: the old per-drone key dir was removed at service start" "[ ! -e $SOCKDIR/hatchery-env-e2e/devices ]"
check "devices.ios: ssh_config for ios-dev and hatchery-ios installed; leftovers of earlier designs gone" "docker exec $ENV_C sh -c '[ -f /etc/ssh/ssh_config.d/hatchery-ios.conf ] && [ -x /usr/local/bin/hatchery-ios ] && [ ! -e /etc/ssh/ssh_config.d/hatchery-devices.conf ] && [ ! -e /usr/local/bin/hatchery-devices-setup ] && [ ! -e /usr/local/bin/hatchery-sim ]'"
check "devices.ios: no devices.sock before enable; ssh ios-dev says so" "[ ! -e $SOCKDIR/hatchery-env-e2e/devices.sock ] && docker exec -u node $ENV_C sh -c 'ssh -o BatchMode=yes ios-dev true 2>&1; echo exit=\$?' | tr '\\n' ' ' | grep -q 'not enabled for this drone.*exit=255'"
check "devices enable e2e ios" "cli devices enable e2e ios | grep -q 'ios enabled for hatchery-env-e2e' && grep -q '\"ios\":true' $SOCKDIR/hatchery-env-e2e.devices.json"
check "devices ca prints the CA public key; the CA is outside every drone mount" "cli devices ca | grep -q '^ssh-ed25519 .* hatchery-ios-ca$' && docker exec $ENV_C sh -c '! ls -aR /var/run/hatchery-sockets 2>/dev/null | grep -q ios_ca'"
check "devices.ios: the env gets a certificate for its ephemeral key (key id = env)" "for i in \$(seq 1 20); do [ -S $SOCKDIR/hatchery-env-e2e/devices.sock ] && break; sleep 0.5; done; docker exec -u node $ENV_C sh -c 'hatchery-ios cert && ssh-keygen -L -f /dev/shm/hatchery-ios-\$(id -u)/id_ed25519-cert.pub' | grep -q 'Key ID: \"hatchery-env-e2e\"'"
check "devices.ios: ssh ios-dev goes through the host to the (unreachable) VM" "docker exec -u node $ENV_C sh -c 'ssh -o BatchMode=yes ios-dev true 2>&1; true' | grep 'the macOS VM (127.0.0.1:1) is not reachable' >/dev/null"
check "devices list" "cli devices list | grep -qx 'hatchery-env-e2e: ios'"
check "devices disable e2e ios removes the socket" "cli devices disable e2e ios >/dev/null && [ ! -e $SOCKDIR/hatchery-env-e2e/devices.sock ] && [ ! -e $SOCKDIR/hatchery-env-e2e.devices.json ]"
cli devices enable e2e ios >/dev/null
check "env: local git/gh token through creds.sock" "docker exec -u node $ENV_C sh -c 'hatchery-token repo=e2e-org/allowed | grep -q ^ghs_e2e'"
check "env: scope enforced locally (403)" "docker exec -u node $ENV_C sh -c 'hatchery-token repo=other-org/x 2>&1 | grep -q \"HTTP 403\"'"

# tailnet: the env joined with its own tagged single-use key
NODES=$(docker exec "$P-hs" headscale nodes list -o json 2>/dev/null || echo '[]')
echo "$NODES" > "$TMP/nodes.json"
check "env joined the tailnet as hatchery-env-e2e" "grep -q '\"hatchery-env-e2e\"' $TMP/nodes.json"
check "env node carries tag:hatchery-env-e2e" "grep -q 'tag:hatchery-env-e2e' $TMP/nodes.json"

echo "== work machine"
mkdir -p "$TMP/mkey"
ssh-keygen -q -t ed25519 -N "" -f "$TMP/mkey/id" -C e2e-machine
docker run --rm "${MOUNTS[@]}" -w /app "$NODE_IMG" node --experimental-strip-types tests/env/machine-setup.ts > "$TMP/mkey/setup.sh"
docker run -d --name "$P-machine" --network "$P" --network-alias machine -v "$TMP/mkey":/k:ro "$MACHINE_IMG" \
  sh -c 'cp /k/id.pub /root/.ssh/authorized_keys && chmod 600 /root/.ssh/authorized_keys && sh /k/setup.sh && exec /usr/sbin/sshd -D -e' >/dev/null
# What the MCP shim writes for a machine (~/.ssh/hatchery-compute/), alias hc-*.
docker exec -i -u node "$ENV_C" sh -c 'mkdir -p ~/.ssh/hatchery-compute && chmod 700 ~/.ssh ~/.ssh/hatchery-compute && cat > ~/.ssh/hatchery-compute/hc-e2e-m && chmod 600 ~/.ssh/hatchery-compute/hc-e2e-m
cat > ~/.ssh/hatchery-compute/config <<EOF
Host hc-e2e-m
  HostName machine
  User root
  IdentityFile ~/.ssh/hatchery-compute/hc-e2e-m
  IdentitiesOnly yes
  StrictHostKeyChecking no
  UserKnownHostsFile /dev/null
  LogLevel ERROR
EOF
chmod 600 ~/.ssh/hatchery-compute/config; echo "Include ~/.ssh/hatchery-compute/config" > ~/.ssh/config; chmod 600 ~/.ssh/config' < "$TMP/mkey/id"
for i in $(seq 1 30); do docker exec -u node "$ENV_C" ssh -o ConnectTimeout=2 hc-e2e-m true 2>/dev/null && break; sleep 1; done

FILL_OK='printf "protocol=https\nhost=github.com\npath=e2e-org/allowed.git\n\n" | git credential fill'
FILL_DENIED='printf "protocol=https\nhost=github.com\npath=other-org/secret.git\n\n" | GIT_TERMINAL_PROMPT=0 git credential fill'

OUT=$(docker exec -u node "$ENV_C" ssh hc-e2e-m "$FILL_OK" 2>&1 || true)
check "machine: git credential fill gets a token through the forwarded socket" "echo '$OUT' | grep -q '^password=ghs_e2e'"
TOK=$(echo "$OUT" | sed -n 's/^password=//p')
LOCAL_TOK=$(docker exec -u node "$ENV_C" hatchery-token repo=e2e-org/allowed)
check "machine token is not the env's cached token" "[ -n '$TOK' ] && [ '$TOK' != '$LOCAL_TOK' ]"

OUT=$(docker exec -u node "$ENV_C" ssh hc-e2e-m "$FILL_DENIED" 2>&1 || true)
check "machine: repo outside the project is refused (403, hint)" "echo \"\$OUT\" | grep -q 'HTTP 403' && echo \"\$OUT\" | grep -q 'hatchery repo connect'"

OUT=$(docker exec "$P-machine" sh -c "$FILL_DENIED; $FILL_OK" 2>&1 || true)
check "machine without SSH session: no credentials, clear message" "echo \"\$OUT\" | grep -q 'no SSH session with credential forwarding' && ! echo \"\$OUT\" | grep -q password="
check "machine: nothing stored (no credential store/cache, no token on disk)" "! docker exec $P-machine sh -c 'git config --system -l; git config --global -l 2>/dev/null; grep -rl ghs_e2e /root /etc /var/lib 2>/dev/null' | grep -q -e 'helper=store' -e 'helper=cache' -e ghs_e2e"

# revocation: the session that delivered $TOK has ended; the wrapper's watcher reports it
REVOKED=no
for i in $(seq 1 15); do
  docker exec "$P-fakegh" node -e 'fetch("http://localhost:8080/_log").then(r=>r.text()).then(console.log)' > "$TMP/gh.json"
  grep -q "\"$TOK\"" <(sed 's/.*"revoked":\[\(.*\)\].*/\1/' "$TMP/gh.json") && { REVOKED=yes; break; }
  sleep 1
done
check "session end revokes the machine's token at GitHub" "[ $REVOKED = yes ]"
check "the env's own token stays valid" "grep -q '$LOCAL_TOK' $TMP/gh.json && ! sed 's/.*\"revoked\":\\[\\(.*\\)\\].*/\\1/' $TMP/gh.json | grep -q '$LOCAL_TOK'"

# concurrency: a long session keeps working while a short one comes and goes
docker exec -u node "$ENV_C" sh -c "ssh hc-e2e-m 'sleep 6; $FILL_OK' > /tmp/long.out 2>&1" &
LONG=$!
sleep 2
docker exec -u node "$ENV_C" ssh hc-e2e-m "$FILL_OK" > "$TMP/short.out" 2>&1 || true
wait $LONG || true
check "short session got a token" "grep -q '^password=ghs_e2e' $TMP/short.out"
check "long session still has its socket after the short one ended" "docker exec $ENV_C grep -q '^password=ghs_e2e' /tmp/long.out"
check "one socket per connection on the machine" "[ \$(docker exec $P-machine sh -c 'ls /run/hatchery | wc -l') -ge 1 ]"

echo "== lifecycle"
check "env list shows the project" "cli env list | grep -q 'e2e .*running'"
check "env shell --print" "cli env shell e2e --print | grep -q 'docker exec -it -u node'"
check "status by project name" "cli status e2e | grep -q hatchery-env-e2e"
cli env stop e2e >/dev/null
check "stopped" "[ \"\$(docker inspect -f '{{.State.Running}}' $ENV_C)\" = false ]"
check "creds sockets gone while stopped" "for i in 1 2 3 4 5 6; do [ -S $SOCKDIR/hatchery-env-e2e/creds.sock ] || exit 0; sleep 0.5; done; false"
cli env start e2e >/dev/null
check "devices.ios: devices.sock back after stop/start" "for i in \$(seq 1 20); do [ -S $SOCKDIR/hatchery-env-e2e/devices.sock ] && exit 0; sleep 0.5; done; false"
check "started again, sockets back" "for i in \$(seq 1 20); do [ -S $SOCKDIR/hatchery-env-e2e/creds-forward.sock ] && exit 0; sleep 0.5; done; false"
check "repo connect by project name" "cli repo connect e2e e2e-org/third >/dev/null && grep -q e2e-org/third $SOCKDIR/hatchery-env-e2e.repos.json"
check "still in the tailnet after restart (state in the socket dir)" "for i in \$(seq 1 20); do docker exec $ENV_C sh -c 'tailscale status --json | grep -q \"\\\"BackendState\\\": \\\"Running\\\"\"' && exit 0; sleep 0.5; done; false"
cli env rm e2e >/dev/null
check "rm removes the container, keeps the project" "[ -z \"\$(docker ps -aq --filter label=hatchery.drone=hatchery-env-e2e)\" ] && [ -f $HOMEDIR/.hatchery/projects/e2e/projekt.md ]"
check "devices.ios: the opt-in stays after rm (outside the mount)" "[ -f $SOCKDIR/hatchery-env-e2e.devices.json ]"

echo
if [ "$FAILS" -eq 0 ]; then echo "e2e: all checks passed"; else echo "e2e: $FAILS check(s) failed"; docker logs "$P-creds" 2>&1 | tail -20; exit 1; fi
