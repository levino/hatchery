#!/usr/bin/env bash
# Provisions a hatchery-compute worker snapshot (run as root by Packer on a
# fresh Ubuntu 24.04 Hetzner server). Idempotent: safe to re-run on the same box.
#
# Env:
#   PREPULL_IMAGES  space-separated image refs to bake into the snapshot
#   NODE_MAJOR      Node.js major line to install (default 22, LTS)
#   SKIP_CLEANUP=1  skip the identity/cleanup step (for debugging a live box)
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
NODE_MAJOR="${NODE_MAJOR:-22}"
PREPULL_IMAGES="${PREPULL_IMAGES:-}"

log() { printf '\n==> %s\n' "$*"; }

if [ "$(id -u)" -ne 0 ]; then
  echo "provision.sh must run as root" >&2
  exit 1
fi

# --- wait for first-boot cloud-init (it runs apt and holds the lock) ---------
log "Waiting for cloud-init to finish"
cloud-init status --wait >/dev/null 2>&1 || true

apt_get() {
  # Retry around the dpkg lock (apt-daily, unattended-upgrades on first boot).
  apt-get -o DPkg::Lock::Timeout=300 -y "$@"
}

# --- base packages ----------------------------------------------------------
log "Installing base packages"
apt_get update
apt_get install --no-install-recommends \
  ca-certificates curl gnupg git jq make build-essential \
  unattended-upgrades apt-transport-https xz-utils openssh-server

# --- Docker CE from Docker's apt repository ---------------------------------
log "Installing Docker CE"
apt_get remove docker.io docker-doc docker-compose podman-docker containerd runc >/dev/null 2>&1 || true
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc.tmp
mv /etc/apt/keyrings/docker.asc.tmp /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
# shellcheck source=/dev/null
. /etc/os-release
cat >/etc/apt/sources.list.d/docker.sources <<SRC
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: ${UBUNTU_CODENAME:-$VERSION_CODENAME}
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
SRC
rm -f /etc/apt/sources.list.d/docker.list
apt_get update
apt_get install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
systemctl enable --now containerd.service docker.service
docker version --format 'docker {{.Server.Version}}'
docker compose version
docker buildx version

# --- unattended-upgrades: security only, never reboot -----------------------
log "Configuring unattended-upgrades (security only)"
cat >/etc/apt/apt.conf.d/20auto-upgrades <<'CONF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
CONF
cat >/etc/apt/apt.conf.d/51hatchery-unattended-upgrades <<'CONF'
// Only the security pocket; workers are disposable and must not reboot mid-job.
Unattended-Upgrade::Allowed-Origins {};
Unattended-Upgrade::Origins-Pattern {
        "origin=Ubuntu,archive=${distro_codename}-security,label=Ubuntu";
        "origin=UbuntuESMApps,archive=${distro_codename}-apps-security";
        "origin=UbuntuESM,archive=${distro_codename}-infra-security";
};
Unattended-Upgrade::Automatic-Reboot "false";
CONF
systemctl enable unattended-upgrades.service >/dev/null

# --- Node.js (official tarball, SHA-256 verified) ---------------------------
log "Installing Node.js ${NODE_MAJOR}.x"
case "$(dpkg --print-architecture)" in
  amd64) NODE_ARCH=x64 ;;
  arm64) NODE_ARCH=arm64 ;;
  *) echo "unsupported architecture" >&2; exit 1 ;;
esac
NODE_DIST="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
curl -fsSL "$NODE_DIST/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
NODE_TARBALL="$(grep -oE "node-v[0-9.]+-linux-${NODE_ARCH}\.tar\.xz" "$tmp/SHASUMS256.txt" | head -n1)"
[ -n "$NODE_TARBALL" ] || { echo "no linux-${NODE_ARCH} tarball in SHASUMS256.txt" >&2; exit 1; }
NODE_VERSION="${NODE_TARBALL#node-}"
NODE_VERSION="${NODE_VERSION%%-linux-*}"
if [ "$(/usr/local/bin/node --version 2>/dev/null || true)" = "$NODE_VERSION" ]; then
  echo "node $NODE_VERSION already installed"
else
  curl -fsSL "$NODE_DIST/$NODE_TARBALL" -o "$tmp/$NODE_TARBALL"
  (cd "$tmp" && grep -E "  ${NODE_TARBALL}\$" SHASUMS256.txt | sha256sum -c -)
  tar -xJf "$tmp/$NODE_TARBALL" -C /usr/local --strip-components=1 --no-same-owner \
    --exclude='*/CHANGELOG.md' --exclude='*/LICENSE' --exclude='*/README.md'
fi
node --version
npm --version

log "Installing @devcontainers/cli"
npm install -g --no-fund --no-audit @devcontainers/cli
devcontainer --version

# --- sshd: keys only --------------------------------------------------------
log "Hardening sshd"
# 00- sorts before Ubuntu's 50-cloud-init.conf; sshd uses the first value it sees.
cat >/etc/ssh/sshd_config.d/00-hatchery.conf <<'CONF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
CONF
sshd -t

# --- pre-pull base images ---------------------------------------------------
if [ -n "$PREPULL_IMAGES" ]; then
  log "Pre-pulling images"
  for img in $PREPULL_IMAGES; do
    ok=0
    for attempt in 1 2 3; do
      if docker pull --quiet "$img"; then ok=1; break; fi
      echo "pull $img failed (attempt $attempt), retrying" >&2
      sleep $((attempt * 5))
    done
    [ "$ok" -eq 1 ] || { echo "could not pull $img" >&2; exit 1; }
  done
  docker image ls
fi

if [ "${SKIP_CLEANUP:-0}" = "1" ]; then
  log "SKIP_CLEANUP=1, leaving identity and caches in place"
  exit 0
fi

# --- cleanup + fresh identity for every clone -------------------------------
log "Cleaning up for snapshot"
npm cache clean --force >/dev/null 2>&1 || true
apt_get autoremove --purge
apt-get clean
rm -rf /var/lib/apt/lists/* /tmp/* /var/tmp/*
journalctl --rotate >/dev/null 2>&1 || true
journalctl --vacuum-time=1s >/dev/null 2>&1 || true
find /var/log -type f \( -name '*.gz' -o -name '*.[0-9]' \) -delete
find /var/log -type f -exec truncate -s 0 {} +

# cloud-init must run again on each worker (the service's user-data).
cloud-init clean --logs --seed

# systemd regenerates an empty machine-id on first boot.
truncate -s 0 /etc/machine-id
rm -f /var/lib/dbus/machine-id
ln -sf /etc/machine-id /var/lib/dbus/machine-id

# Host keys: cloud-init regenerates them on first boot (new instance id).
rm -f /etc/ssh/ssh_host_*

# Packer's temporary key; workers get theirs from cloud-init.
rm -f /root/.ssh/authorized_keys /root/.bash_history
unset HISTFILE

sync
log "Done"
