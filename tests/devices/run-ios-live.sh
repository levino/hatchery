#!/bin/sh
# devices.ios end to end against a throwaway sshd container that plays the
# macOS VM: user `sim` (and an `admin`), the real devices/ios/install.sh run
# against an authorized_keys left by the earlier designs, the real
# hatchery-sim with a fake xcrun. A second container plays the hatchery host
# (CA + devices.sock) and a drone (the feature's hatchery-ios + ssh_config,
# plain `ssh ios-dev`). Everything it creates is removed on exit.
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

docker build -q -t "$IMG" -f - . >/dev/null <<'EOF2'
FROM debian:bookworm-slim
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends openssh-server sudo procps >/dev/null \
 && mkdir -p /run/sshd \
 && useradd -m -s /bin/bash sim && useradd -m -s /bin/bash admin \
 && printf 'PasswordAuthentication no\nPermitRootLogin no\n' > /etc/ssh/sshd_config.d/hc.conf
COPY devices/ios/hatchery-sim devices/ios/install.sh /opt/hatchery-ios/
COPY tests/devices/fake-xcrun /usr/local/bin/xcrun
RUN chmod 755 /usr/local/bin/xcrun
# authorized_keys as on a VM upgraded from 1.16/1.17: the management line, a
# per-drone line, the forced-command host line, and a hand-made key that stays.
CMD ["sh", "-c", "mkdir -p /home/sim/.ssh && { printf 'restrict,command=\"/usr/local/bin/hatchery-sim-keys\" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA hatchery-manage\\n'; printf 'restrict,command=\"/usr/local/bin/hatchery-sim-shell hatchery-org-app\" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB hatchery-drone:hatchery-org-app\\n'; printf 'restrict,command=\"/usr/local/bin/hatchery-sim-shell\" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIC hatchery-host\\n'; printf 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAID levin@mac\\n'; } > /home/sim/.ssh/authorized_keys && sh /opt/hatchery-ios/install.sh \"$(cat /keys/ios_ca.pub)\" > /keys/install.log 2>&1 && exec /usr/sbin/sshd -D -e"]
EOF2

docker network create "$P" >/dev/null
docker volume create "$P" >/dev/null
docker run --rm -v "$P":/keys debian:bookworm-slim sh -c 'apt-get update -qq >/dev/null && apt-get install -y -qq openssh-client >/dev/null \
  && ssh-keygen -q -t ed25519 -N "" -C hatchery-ios-ca -f /keys/ios_ca && ssh-keygen -q -t ed25519 -N "" -C rogue -f /keys/rogue_ca && chmod 644 /keys/*'
docker run -d --name "$P-vm" --network "$P" -v "$P":/keys "$IMG" >/dev/null

docker run --rm --network "$P" -v "$P":/keys:ro -v "$PWD":/app -w /app \
  -e HATCHERY_LIVE_IOS=1 -e HATCHERY_LIVE_IOS_HOST="$P-vm" \
  node:24-slim sh -c 'apt-get update -qq && apt-get install -y -qq openssh-client procps >/dev/null 2>&1 \
    && mkdir -p /sockets/_devices && chmod 700 /sockets/_devices \
    && cp /keys/ios_ca /sockets/_devices/ios_ca && cp /keys/ios_ca.pub /sockets/_devices/ios_ca.pub && chmod 600 /sockets/_devices/ios_ca \
    && cp /keys/rogue_ca /tmp/rogue_ca && chmod 600 /tmp/rogue_ca \
    && install -m 755 features/hatchery/hatchery-ios.mjs /usr/local/bin/hatchery-ios \
    && install -m 644 features/hatchery/hatchery-ios.ssh_config /etc/ssh/ssh_config.d/hatchery-ios.conf \
    && mkdir -p /var/run && ln -sfn /sockets/hatchery-org-app /var/run/hatchery-sockets \
    && node --experimental-strip-types --test tests/devices/ios-live.test.ts'

echo "--- install.sh on the VM"
docker exec "$P-vm" cat /keys/install.log
echo "--- sshd logs the key id (= drone) of every login"
docker logs "$P-vm" 2>&1 | grep -E 'Accepted publickey for sim .*ID hatchery-org-app \(serial [0-9]+\) CA ED25519' | head -1 | grep -q . \
  && echo "ok: Accepted publickey for sim ... ID hatchery-org-app (serial ...) CA ED25519 ..." \
  || { echo "FAIL: no key id in the sshd log"; docker logs "$P-vm" 2>&1 | tail -20; exit 1; }
