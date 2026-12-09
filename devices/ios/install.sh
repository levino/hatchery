#!/bin/sh
# One-time setup of the macOS VM for hatchery (docs/devices.mdx).
# Run on the VM as an admin, from a copy of this directory:
#
#   sudo sh install.sh '<hatchery CA public key>'
#
# The key is the output of `hatchery devices ca` on the hatchery host (the
# contents of <socketDir>/_devices/ios_ca.pub). Without an argument the CA key
# of a previous install is kept. Idempotent; run it again after changing the
# scripts.
#
# Drones get FULL ssh access as user `sim`, with SSH certificates the hatchery
# host signs (principal `sim`, key id = drone, valid ~1 h). This script:
#   /etc/ssh/hatchery_ios_ca.pub             the CA sshd trusts (TrustedUserCAKeys)
#   /etc/ssh/hatchery_principals/<user>      only `sim` may log in with a certificate,
#                                            only as principal `sim`
#   /etc/ssh/sshd_config.d/050-hatchery-ios.conf
#                                            the above + LogLevel VERBOSE (the key id =
#                                            drone is logged), AcceptEnv HATCHERY_DRONE,
#                                            ExposeAuthInfo (hatchery-sim reads the key id),
#                                            no agent forwarding, local forwarding only
#   /etc/sudoers.d/hatchery-sim              passwordless sudo for `sim`
#   ~sim/work                                drones work in ~sim/work/<drone>
#   /usr/local/bin/hatchery-sim              the simulator helper (+ reap, launchd 5 min)
#   /usr/local/etc/hatchery-sim.conf         limits (kept if it exists)
# and removes what the earlier designs left: every hatchery line in
# ~sim/.ssh/authorized_keys (per-drone keys, the forced-command host key; the
# old file is kept as authorized_keys.bak-<time>), hatchery-sim-shell and
# hatchery-sim-keys.
#
# Runs on Linux too (the test container): launchd and dscl parts are skipped
# there. Paths can be moved with HATCHERY_SSHD_DIR / HATCHERY_SUDOERS_DIR (tests).
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
SIM_USER=${HATCHERY_SIM_USER:-sim}
SSHD_DIR=${HATCHERY_SSHD_DIR:-/etc/ssh}
SUDOERS_DIR=${HATCHERY_SUDOERS_DIR:-/etc/sudoers.d}
LABEL=de.levinkeller.hatchery-sim-reap
PLIST=/Library/LaunchDaemons/$LABEL.plist
CA_FILE=$SSHD_DIR/hatchery_ios_ca.pub
PRINCIPALS_DIR=$SSHD_DIR/hatchery_principals
CONF_DIR=$SSHD_DIR/sshd_config.d
CONF=$CONF_DIR/050-hatchery-ios.conf
CA_PUB=${1:-}
DARWIN=""
[ "$(uname -s)" = Darwin ] && DARWIN=1

[ "$(id -u)" = 0 ] || { echo "run with sudo" >&2; exit 1; }
id "$SIM_USER" >/dev/null 2>&1 || { echo "user $SIM_USER does not exist" >&2; exit 1; }
if [ -n "$DARWIN" ]; then
  SIM_HOME=$(dscl . -read "/Users/$SIM_USER" NFSHomeDirectory 2>/dev/null | awk '{print $2}')
else
  SIM_HOME=$(getent passwd "$SIM_USER" | cut -d: -f6)
fi
[ -n "$SIM_HOME" ] || SIM_HOME=/Users/$SIM_USER
SIM_GROUP=$(id -gn "$SIM_USER")

# --- the CA --------------------------------------------------------------------
if [ -z "$CA_PUB" ]; then
  [ -s "$CA_FILE" ] || { echo "no CA key given and none installed yet: sudo sh install.sh \"\$(hatchery devices ca)\" (run that on the hatchery host)" >&2; exit 1; }
  CA_PUB=$(cat "$CA_FILE")
fi
set -f
# shellcheck disable=SC2086
set -- $CA_PUB
set +f
[ "${1:-}" = ssh-ed25519 ] || { echo "not an ssh-ed25519 public key: $CA_PUB" >&2; exit 1; }
case "${2:-}" in "" | *[!A-Za-z0-9+/=]*) echo "not a public key: $CA_PUB" >&2; exit 1 ;; esac
mkdir -p "$SSHD_DIR" "$PRINCIPALS_DIR" "$CONF_DIR"
printf '%s %s hatchery-ios-ca\n' "$1" "$2" > "$CA_FILE.new"
chmod 644 "$CA_FILE.new"
mv -f "$CA_FILE.new" "$CA_FILE"
# Only $SIM_USER has a principals file: certificates for any other user are refused.
printf '%s\n' "$SIM_USER" > "$PRINCIPALS_DIR/$SIM_USER"
chmod 755 "$PRINCIPALS_DIR"
chmod 644 "$PRINCIPALS_DIR/$SIM_USER"
chown -R 0:0 "$PRINCIPALS_DIR" "$CA_FILE" 2>/dev/null || true

# --- sshd ----------------------------------------------------------------------
MAIN=$SSHD_DIR/sshd_config
if [ -f "$MAIN" ] && ! grep -Eq "^[[:space:]]*Include[[:space:]]+$CONF_DIR/" "$MAIN"; then
  cp -p "$MAIN" "$MAIN.bak-$(date +%Y%m%d-%H%M%S)"
  { echo "Include $CONF_DIR/*"; cat "$MAIN"; } > "$MAIN.new" && mv -f "$MAIN.new" "$MAIN"
  echo "sshd_config: added Include $CONF_DIR/* at the top (backup kept)"
fi
OLD_CONF=""
[ -f "$CONF" ] && OLD_CONF=$(cat "$CONF")
cat > "$CONF.new" <<EOF
# hatchery devices.ios (docs/devices.mdx), written by install.sh. First value wins
# in sshd_config, so this file sorts early.
LogLevel VERBOSE
TrustedUserCAKeys $CA_FILE
AuthorizedPrincipalsFile $PRINCIPALS_DIR/%u
Match User $SIM_USER
  AcceptEnv HATCHERY_DRONE
  ExposeAuthInfo yes
  AllowAgentForwarding no
  AllowTcpForwarding local
  X11Forwarding no
EOF
chmod 644 "$CONF.new"
mv -f "$CONF.new" "$CONF"
SSHD=$(command -v sshd || echo /usr/sbin/sshd)
if ! "$SSHD" -t -f "$MAIN" 2>/tmp/hatchery-sshd-t.$$; then
  cat /tmp/hatchery-sshd-t.$$ >&2
  rm -f /tmp/hatchery-sshd-t.$$
  if [ -n "$OLD_CONF" ]; then printf '%s\n' "$OLD_CONF" > "$CONF"; else rm -f "$CONF"; fi
  echo "sshd -t failed: $CONF restored, nothing else changed in sshd" >&2
  exit 1
fi
rm -f /tmp/hatchery-sshd-t.$$
# macOS starts sshd per connection (launchd), so the next login reads the new
# config; nothing to restart. A running Linux sshd (tests) is reloaded by the caller.

# --- sudo for sim ----------------------------------------------------------------
mkdir -p "$SUDOERS_DIR"
printf '# hatchery devices.ios (docs/devices.mdx): drones are full admins of this VM.\n%s ALL=(ALL) NOPASSWD: ALL\n' "$SIM_USER" > "$SUDOERS_DIR/hatchery-sim.new"
chmod 440 "$SUDOERS_DIR/hatchery-sim.new"
if command -v visudo >/dev/null 2>&1 && ! visudo -cf "$SUDOERS_DIR/hatchery-sim.new" >/dev/null; then
  rm -f "$SUDOERS_DIR/hatchery-sim.new"
  echo "visudo rejected the sudoers file" >&2
  exit 1
fi
mv -f "$SUDOERS_DIR/hatchery-sim.new" "$SUDOERS_DIR/hatchery-sim"

# --- authorized_keys: no hatchery keys any more -------------------------------------
AK=$SIM_HOME/.ssh/authorized_keys
mkdir -p "$SIM_HOME/.ssh"
touch "$AK"
if grep -Eq 'hatchery-sim-shell|hatchery-sim-keys| hatchery-(host|manage)$| hatchery-drone:' "$AK"; then
  bak="$AK.bak-$(date +%Y%m%d-%H%M%S)"
  cp -p "$AK" "$bak"
  grep -Ev 'hatchery-sim-shell|hatchery-sim-keys| hatchery-(host|manage)$| hatchery-drone:' "$bak" > "$AK.new" || true
  chmod 600 "$AK.new"
  mv -f "$AK.new" "$AK"
  n=$(grep -Ec 'hatchery-sim-shell|hatchery-sim-keys| hatchery-(host|manage)$| hatchery-drone:' "$bak" || true)
  echo "authorized_keys: removed $n hatchery line(s) of the earlier designs; old file: $bak"
  grep -E 'hatchery-sim-shell|hatchery-sim-keys| hatchery-(host|manage)$| hatchery-drone:' "$bak" | awk '{ print "  removed: " $NF }' || true
else
  echo "authorized_keys: no hatchery lines"
fi
chown -R "$SIM_USER:$SIM_GROUP" "$SIM_HOME/.ssh"
chmod 700 "$SIM_HOME/.ssh"
chmod 600 "$AK"

# --- work dirs, scripts ---------------------------------------------------------------
mkdir -p "$SIM_HOME/work"
chown "$SIM_USER:$SIM_GROUP" "$SIM_HOME/work"
chmod 755 "$SIM_HOME/work"

mkdir -p /usr/local/bin /usr/local/etc
install -m 755 "$HERE/hatchery-sim" /usr/local/bin/hatchery-sim
# The forced commands of the earlier designs.
rm -f /usr/local/bin/hatchery-sim-shell /usr/local/bin/hatchery-sim-keys

cat > /usr/local/bin/hatchery-sim-reap <<EOF
#!/bin/sh
# launchd (as root) -> hatchery-sim reap as $SIM_USER, inside $SIM_USER's launchd
# context so CoreSimulator sees the same devices as an ssh session does.
U=\$(id -u $SIM_USER)
launchctl asuser "\$U" sudo -u $SIM_USER -H /usr/local/bin/hatchery-sim reap \\
  || sudo -u $SIM_USER -H /usr/local/bin/hatchery-sim reap
EOF
chmod 755 /usr/local/bin/hatchery-sim-reap

if [ ! -f /usr/local/etc/hatchery-sim.conf ]; then
  cat > /usr/local/etc/hatchery-sim.conf <<'EOF'
# hatchery-sim limits (sourced by /usr/local/bin/hatchery-sim). The VM has 6 cores / 16 GB.
HATCHERY_SIM_MAX_BOOTED=3     # simulators running at once; a boot beyond waits
HATCHERY_SIM_IDLE_MIN=30      # shut down a device unused for this long
HATCHERY_SIM_WAIT_SEC=900     # how long a boot waits for a free slot
HATCHERY_SIM_MODEL="iPhone 17"
EOF
  chmod 644 /usr/local/etc/hatchery-sim.conf
fi

if [ -n "$DARWIN" ]; then
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/usr/local/bin/hatchery-sim-reap</string></array>
  <key>StartInterval</key><integer>300</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>/var/log/hatchery-sim-reap.log</string>
  <key>StandardErrorPath</key><string>/var/log/hatchery-sim-reap.log</string>
</dict>
</plist>
EOF
  chmod 644 "$PLIST"
  chown root:wheel "$PLIST"
  launchctl bootout "system/$LABEL" 2>/dev/null || true
  launchctl bootstrap system "$PLIST"
fi

echo "installed: CA $CA_FILE (principal $SIM_USER), $CONF, sudoers, $SIM_HOME/work, hatchery-sim${DARWIN:+, hatchery-sim-reap (launchd every 5 min)}"
echo "check from a drone with iOS enabled: ssh ios-dev 'whoami; echo \$HATCHERY_DRONE; sudo -n true && echo sudo ok'"
