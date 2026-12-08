#!/bin/sh
# devices.ios end to end against a throwaway sshd container that plays the
# macOS VM: user `sim`, the real hatchery-sim scripts, a fake xcrun. A second
# container plays the hatchery host (creds-service code with the management
# key) and a drone (ssh ios-dev with the key the host made).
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
COPY devices/ios/hatchery-sim devices/ios/hatchery-sim-shell devices/ios/hatchery-sim-keys /usr/local/bin/
COPY tests/devices/fake-xcrun /usr/local/bin/xcrun
RUN chmod 755 /usr/local/bin/hatchery-sim* /usr/local/bin/xcrun
# What devices/ios/install.sh does on macOS for the management key (dscl/launchctl aside).
CMD ["sh", "-c", "mkdir -p /home/sim/.ssh && printf 'restrict,command=\"/usr/local/bin/hatchery-sim-keys\" %s hatchery-manage\\n' \"$(cut -d' ' -f1,2 /keys/manage.pub)\" > /home/sim/.ssh/authorized_keys && chown -R sim:sim /home/sim/.ssh && chmod 700 /home/sim/.ssh && chmod 600 /home/sim/.ssh/authorized_keys && exec /usr/sbin/sshd -D -e"]
EOF

docker network create "$P" >/dev/null
docker volume create "$P" >/dev/null
docker run --rm -v "$P":/keys debian:bookworm-slim sh -c 'apt-get update -qq >/dev/null && apt-get install -y -qq openssh-client >/dev/null && ssh-keygen -q -t ed25519 -N "" -C hatchery-manage -f /keys/manage && chmod 644 /keys/manage.pub'
docker run -d --name "$P-vm" --network "$P" -v "$P":/keys:ro "$IMG" >/dev/null

docker run --rm --network "$P" -v "$P":/keys:ro -v "$PWD":/app -w /app \
  -e HATCHERY_LIVE_IOS=1 -e HATCHERY_LIVE_IOS_HOST="$P-vm" \
  node:24-slim sh -c 'apt-get update -qq && apt-get install -y -qq openssh-client procps >/dev/null 2>&1 \
    && mkdir -p /sockets/_devices && cp /keys/manage /sockets/_devices/ios_manage_ed25519 && chmod 600 /sockets/_devices/ios_manage_ed25519 \
    && node --experimental-strip-types --test tests/devices/ios-live.test.ts'
