#!/bin/sh
# Run tests/compute/ssh-live.test.ts against a throwaway sshd container.
# Everything it creates (image, network, volume, containers) is removed on exit.
set -eu
cd "$(dirname "$0")/../.."
P=hc-ssh-live-$$
IMG=$P-img

cleanup() {
  docker rm -f "$P-sshd" >/dev/null 2>&1 || true
  docker network rm "$P" >/dev/null 2>&1 || true
  docker volume rm "$P" >/dev/null 2>&1 || true
  docker image rm "$IMG" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

docker build -q -t "$IMG" - >/dev/null <<'EOF'
FROM debian:bookworm-slim
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends openssh-server git procps iproute2 ca-certificates python3 >/dev/null \
 && mkdir -p /run/sshd /root/.ssh && chmod 700 /root/.ssh \
 && printf 'PermitRootLogin prohibit-password\nPasswordAuthentication no\n' > /etc/ssh/sshd_config.d/hc.conf
CMD ["sh", "-c", "cp /keys/id.pub /root/.ssh/authorized_keys && chmod 600 /root/.ssh/authorized_keys && exec /usr/sbin/sshd -D -e"]
EOF

docker network create "$P" >/dev/null
docker volume create "$P" >/dev/null
docker run --rm -v "$P":/keys "$IMG" sh -c 'ssh-keygen -q -t ed25519 -N "" -f /keys/id && chmod 644 /keys/id.pub'
docker run -d --name "$P-sshd" --network "$P" -v "$P":/keys:ro "$IMG" >/dev/null

docker run --rm --network "$P" -v "$P":/keys:ro -v "$PWD":/app -w /app \
  -e HATCHERY_LIVE_SSH=1 -e HATCHERY_LIVE_SSH_HOST="$P-sshd" -e HATCHERY_LIVE_SSH_KEY=/tmp/id \
  node:24-slim sh -c 'apt-get update -qq && apt-get install -y -qq openssh-client git git-lfs procps >/dev/null 2>&1 \
    && cp /keys/id /tmp/id && chmod 600 /tmp/id \
    && node --experimental-strip-types --test tests/compute/ssh-live.test.ts'
