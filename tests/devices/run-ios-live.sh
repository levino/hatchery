#!/bin/sh
# devices.ios end to end against a throwaway sshd container that plays the
# macOS VM: user `sim`, the real hatchery-sim scripts, a fake xcrun, and
# authorized_keys written by install.sh's own authorized_keys step. A second
# container plays the hatchery host (devices.sock + ssh with the host key) and
# a drone (the hatchery-sim client on that socket).
# Everything it creates (image, network, volume, containers) is removed on exit.
set -eu
cd "$(dirname "$0")/../.."
P=hios-live-$$
IMG=$P-img

cleanup() {
  docker rm -f "$P-vm" >/dev/null 2>&1 || true
  docker network rm "$P" >/dev/null 2>&1 || true
  docker volume rm "$P" >/dev/null 2>&1 || true
  docker image rm "$IMG" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

docker build -q -t "$IMG" -f - . >/dev/null <<'EOF'
FROM debian:bookworm-slim
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends openssh-server procps >/dev/null \
 && mkdir -p /run/sshd \
 && useradd -m -s /bin/bash sim \
 && printf 'PasswordAuthentication no\nPermitRootLogin no\n' > /etc/ssh/sshd_config.d/hc.conf
COPY devices/ios/hatchery-sim devices/ios/hatchery-sim-shell devices/ios/install.sh /usr/local/bin/
COPY tests/devices/fake-xcrun /usr/local/bin/xcrun
RUN chmod 755 /usr/local/bin/hatchery-sim* /usr/local/bin/xcrun
# authorized_keys as on a VM upgraded from 1.16: the old management line, a
# per-drone line and a hand-made one; install.sh's authorized_keys step (the
# part that is not dscl/launchctl) must leave only the host key.
CMD ["sh", "-c", "mkdir -p /home/sim/.ssh && { printf 'restrict,command=\"/usr/local/bin/hatchery-sim-keys\" %s hatchery-manage\\n' \"$(cut -d' ' -f1,2 /keys/manage.pub)\"; printf 'restrict,command=\"/usr/local/bin/hatchery-sim-shell hatchery-org-app\" %s hatchery-drone:hatchery-org-app\\n' \"$(cut -d' ' -f1,2 /keys/olddrone.pub)\"; } > /home/sim/.ssh/authorized_keys && HATCHERY_SIM_AUTHORIZED_KEYS=/home/sim/.ssh/authorized_keys sh /usr/local/bin/install.sh --keys-only && chown -R sim:sim /home/sim/.ssh && chmod 700 /home/sim/.ssh && chmod 600 /home/sim/.ssh/authorized_keys && exec /usr/sbin/sshd -D -e"]
EOF

docker network create "$P" >/dev/null
docker volume create "$P" >/dev/null
docker run --rm -v "$P":/keys debian:bookworm-slim sh -c 'apt-get update -qq >/dev/null && apt-get install -y -qq openssh-client >/dev/null && ssh-keygen -q -t ed25519 -N "" -C hatchery-manage -f /keys/manage && ssh-keygen -q -t ed25519 -N "" -C old -f /keys/olddrone && chmod 644 /keys/*'
docker run -d --name "$P-vm" --network "$P" -v "$P":/keys:ro "$IMG" >/dev/null

docker run --rm --network "$P" -v "$P":/keys:ro -v "$PWD":/app -w /app \
  -e HATCHERY_LIVE_IOS=1 -e HATCHERY_LIVE_IOS_HOST="$P-vm" \
  node:24-slim sh -c 'apt-get update -qq && apt-get install -y -qq openssh-client procps >/dev/null 2>&1 \
    && mkdir -p /sockets/_devices && cp /keys/manage /sockets/_devices/ios_manage_ed25519 && chmod 600 /sockets/_devices/ios_manage_ed25519 \
    && cp /keys/olddrone /tmp/olddrone && chmod 600 /tmp/olddrone \
    && node --experimental-strip-types --test tests/devices/ios-live.test.ts'
