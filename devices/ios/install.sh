#!/bin/sh
# One-time setup of the iOS simulator VM for hatchery drones (docs/devices.mdx).
# Run on the VM as an admin, from a copy of this directory:
#
#   sudo sh install.sh '<management public key>'
#
# Idempotent; run it again after changing the scripts. Installs
#   /usr/local/bin/hatchery-sim         the drones' simulator helper
#   /usr/local/bin/hatchery-sim-shell   forced command of every drone key
#   /usr/local/bin/hatchery-sim-keys    forced command of the management key
#   /usr/local/bin/hatchery-sim-reap    run by launchd every 5 min
#   /usr/local/etc/hatchery-sim.conf    limits (kept if it exists)
#   /Library/LaunchDaemons/de.levinkeller.hatchery-sim-reap.plist
# and puts the management key (restricted to hatchery-sim-keys) into
# ~sim/.ssh/authorized_keys. Drone keys are added by the hatchery host.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
SIM_USER=${HATCHERY_SIM_USER:-sim}
LABEL=de.levinkeller.hatchery-sim-reap
PLIST=/Library/LaunchDaemons/$LABEL.plist
MANAGE_PUB=${1:-}

[ "$(id -u)" = 0 ] || { echo "run with sudo" >&2; exit 1; }
id "$SIM_USER" >/dev/null 2>&1 || { echo "user $SIM_USER does not exist" >&2; exit 1; }
SIM_HOME=$(dscl . -read "/Users/$SIM_USER" NFSHomeDirectory 2>/dev/null | awk '{print $2}')
[ -n "$SIM_HOME" ] || SIM_HOME=/Users/$SIM_USER
SIM_GROUP=$(id -gn "$SIM_USER")

mkdir -p /usr/local/bin /usr/local/etc
for f in hatchery-sim hatchery-sim-shell hatchery-sim-keys; do
  install -m 755 -o root "$HERE/$f" "/usr/local/bin/$f"
done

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

# Management key: may only run hatchery-sim-keys (sync/list/reap).
SSH_DIR=$SIM_HOME/.ssh
AK=$SSH_DIR/authorized_keys
mkdir -p "$SSH_DIR"
touch "$AK"
if [ -n "$MANAGE_PUB" ]; then
  set -f
  # shellcheck disable=SC2086
  set -- $MANAGE_PUB
  set +f
  case "${1:-}" in ssh-ed25519 | ecdsa-sha2-*) ;; *) echo "not a public key: $MANAGE_PUB" >&2; exit 1 ;; esac
  [ -n "${2:-}" ] || { echo "not a public key: $MANAGE_PUB" >&2; exit 1; }
  { grep -v ' hatchery-manage$' "$AK" || true; printf 'restrict,command="/usr/local/bin/hatchery-sim-keys" %s %s hatchery-manage\n' "$1" "$2"; } > "$AK.new"
  mv -f "$AK.new" "$AK"
  echo "management key installed (restricted to hatchery-sim-keys)"
elif ! grep -q ' hatchery-manage$' "$AK"; then
  echo "WARNING: no management key given and none installed; the hatchery host cannot add drone keys" >&2
fi
chown -R "$SIM_USER:$SIM_GROUP" "$SSH_DIR"
chmod 700 "$SSH_DIR"
chmod 600 "$AK"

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

echo "installed: hatchery-sim, hatchery-sim-shell, hatchery-sim-keys, hatchery-sim-reap (launchd every 5 min)"
echo "check: sudo -u $SIM_USER -H env HATCHERY_DRONE=test /usr/local/bin/hatchery-sim status"
