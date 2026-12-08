#!/bin/bash
# Tailnet join of a work machine against a local Headscale v0.29.3 (production
# version), no real server touched:
#   1. HeadscaleClient mints the machine key (ephemeral, single-use, tag:hc-<project>)
#   2. a "machine" container runs the exact cloud-init join commands
#      (tailnetJoinCommands + TAILNET_READY_CHECK from src/compute/tailnet.ts)
#   3. Headscale shows the node with the tag; a second use of the key fails
#   4. deleteNodesNamed removes it (what destroy does)
#   5. a key for a project missing from the policy's tagOwners: reported (v0.29.3
#      accepts the join, so tagOwners alone does not stop a wrong tag; the ACL rules do)
# Needs the env image (images/env/build.sh) for its tailscale binary.
set -euo pipefail
cd "$(dirname "$0")/../.."
REPO="$PWD"
P="hc-hs-live-$$"
TMP="$(mktemp -d /tmp/hc-hs.XXXXXX)"
IMG="${HATCHERY_E2E_ENV_IMAGE:-hatchery-env:latest}"
FAILS=0
pass() { echo "  ok   $1"; }
fail() { echo "  FAIL $1"; FAILS=$((FAILS + 1)); }
check() { if ( eval "$2" ); then pass "$1"; else fail "$1"; fi; }
cleanup() {
  for c in hs m1 m2 m3; do docker rm -f "$P-$c" >/dev/null 2>&1 || true; done
  docker network rm "$P" >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT INT TERM

docker network create "$P" >/dev/null
cat > "$TMP/config.yaml" <<'EOF'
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
docker run --rm -v "$REPO":/app -w /app -e HATCHERY_HEADSCALE_AUTH_KEY=x -e HATCHERY_TAILSCALE_DOMAIN=x node:24-slim \
  node --experimental-strip-types -e '
    import("/app/src/compute/tailnet.ts").then((t) => process.stdout.write(t.aclSnippet({ tagPrefix: "tag:hc-", envTagPrefix: "tag:hatchery-env-", admins: ["hatchery@"] }, ["live"])))' \
  > "$TMP/policy.hujson"
docker run -d --name "$P-hs" --network "$P" --network-alias hs -v "$TMP/config.yaml":/etc/headscale/config.yaml:ro \
  -v "$TMP/policy.hujson":/etc/headscale/policy.hujson:ro headscale/headscale:v0.29.3 serve >/dev/null
for i in $(seq 1 30); do docker exec "$P-hs" headscale users list >/dev/null 2>&1 && break; sleep 1; done
docker exec "$P-hs" headscale users create hatchery >/dev/null
API_KEY=$(docker exec "$P-hs" headscale apikeys create -e 1h 2>/dev/null | tail -1)

node_ts() { # run TS against the local headscale from inside the test network
  docker run --rm --network "$P" -v "$REPO":/app -w /app -e HATCHERY_HEADSCALE_API_KEY="$API_KEY" node:24-slim \
    node --experimental-strip-types --input-type=module -e "$1"
}
mint() {
  node_ts "
    const t = await import('/app/src/compute/tailnet.ts');
    const cfg = t.loadTailnetConfig({ enabled: true, headscaleUrl: 'http://hs:8080', user: 'hatchery' }, process.env);
    const k = await t.machineTailnet(cfg).mintMachineKey('$1', '$2');
    process.stdout.write(JSON.stringify(k));"
}
join_cmds() {
  node_ts "
    const t = await import('/app/src/compute/tailnet.ts');
    process.stdout.write(['mkdir -p /var/lib/hatchery', ...t.tailnetJoinCommands({ loginServer: 'http://hs:8080', hostname: '$1' }),
      'if ' + t.TAILNET_READY_CHECK + '; then echo READY; else echo NOT-READY; fi'].join('\n') + '\n');"
}
machine() { # name key
  docker run -d --name "$P-$1" --network "$P" --entrypoint sh "$IMG" -c 'mkdir -p /var/run/tailscale; tailscaled --tun=userspace-networking --statedir=/tmp/ts >/tmp/tsd.log 2>&1 & sleep infinity' >/dev/null
  docker exec "$P-$1" sh -c "mkdir -p /var/lib/hatchery && printf '%s' '$2' > /var/lib/hatchery/ts-authkey && chmod 600 /var/lib/hatchery/ts-authkey"
  sleep 1
  join_cmds "$3" | docker exec -i "$P-$1" sh 2>&1
}

echo "== machine joins with a minted key"
K=$(mint hatchery-env-live hc-live-abc12345)
KEY=$(echo "$K" | sed 's/.*"authKey":"\([^"]*\)".*/\1/')
check "key minted with tag:hc-live" "echo '$K' | grep -q '\"tag\":\"tag:hc-live\"'"
OUT=$(machine m1 "$KEY" hc-live-abc12345)
echo "$OUT" | sed 's/^/    /'
check "cloud-init join commands: tailscale up ok, ready check passes" "echo \"\$OUT\" | grep -q '^READY$'"
check "key file deleted after the join" "! docker exec $P-m1 test -e /var/lib/hatchery/ts-authkey"
NODES=$(docker exec "$P-hs" headscale nodes list -o json)
check "node hc-live-abc12345 with tag:hc-live" "echo '$NODES' | tr -d '\n\t ' | grep -q '\"given_name\":\"hc-live-abc12345\".*tag:hc-live\\|tag:hc-live.*\"given_name\":\"hc-live-abc12345\"'"
KEYS=$(docker exec "$P-hs" headscale preauthkeys list -o json 2>/dev/null || true)
check "the key is ephemeral, single-use and now used" "echo '$KEYS' | tr -d '\n\t ' | grep -q '\"used\":true' && echo '$KEYS' | tr -d '\n\t ' | grep -q '\"ephemeral\":true' && ! echo '$KEYS' | tr -d '\n\t ' | grep -q '\"reusable\":true'"

echo "== single use: the same key cannot join a second machine"
OUT2=$(machine m2 "$KEY" hc-live-second || true)
check "second join refused" "echo \"\$OUT2\" | grep -q NOT-READY"

echo "== destroy removes the node right away"
node_ts "
  const t = await import('/app/src/compute/tailnet.ts');
  const cfg = t.loadTailnetConfig({ enabled: true, headscaleUrl: 'http://hs:8080', user: 'hatchery' }, process.env);
  await t.machineTailnet(cfg).removeMachine('hc-live-abc12345');"
check "node gone" "! docker exec $P-hs headscale nodes list -o json | grep -q hc-live-abc12345"

echo "== project missing from tagOwners"
K3=$(mint hatchery-env-unknown hc-unkn-abc12345)
KEY3=$(echo "$K3" | sed 's/.*"authKey":"\([^"]*\)".*/\1/')
OUT3=$(machine m3 "$KEY3" hc-unkn-abc12345 || true)
echo "$OUT3" | tail -3 | sed 's/^/    /'
if echo "$OUT3" | grep -q '^READY$'; then
  echo "  note: headscale accepted a tag that is not in tagOwners"
else
  pass "join with a tag missing from tagOwners fails (machine never becomes ready)"
fi

echo
if [ "$FAILS" -eq 0 ]; then echo "headscale live: all checks passed"; else echo "headscale live: $FAILS failed"; docker logs "$P-hs" 2>&1 | tail -20; exit 1; fi
