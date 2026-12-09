#!/bin/sh
# One-time setup of the iOS simulator VM for hatchery (docs/devices.mdx).
# Run on the VM as an admin, from a copy of this directory:
#
#   sudo sh install.sh ['<hatchery host public key>']
#
# Idempotent; run it again after changing the scripts. Installs
#   /usr/local/bin/hatchery-sim         the simulator helper
#   /usr/local/bin/hatchery-sim-shell   forced command of the hatchery host key
#   /usr/local/bin/hatchery-sim-reap    run by launchd every 5 min
#   /usr/local/etc/hatchery-sim.conf    limits (kept if it exists)
#   /Library/LaunchDaemons/de.levinkeller.hatchery-sim-reap.plist
# and makes ~sim/.ssh/authorized_keys exactly ONE line: the hatchery host key,
# restricted to hatchery-sim-shell. Every other line (the per-drone keys of the
# old design, the old hatchery-manage line, keys added by hand) is removed; the
# previous file is kept as authorized_keys.bak-<time>. Without a key argument
# the key of the existing hatchery-host / hatchery-manage line is reused.
#
#   sh install.sh --keys-only '<key>'   only the authorized_keys step, on the file
#                                       $HATCHERY_SIM_AUTHORIZED_KEYS (tests)
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
SIM_USER=${HATCHERY_SIM_USER:-sim}
LABEL=de.levinkeller.hatchery-sim-reap
PLIST=/Library/LaunchDaemons/$LABEL.plist
KEYS_ONLY=""
if [ "${1:-}" = "--keys-only" ]; then KEYS_ONLY=1; shift; fi
HOST_PUB=${1:-}

# write_authorized_keys <file>: the file becomes exactly the host key line.
write_authorized_keys() {
  AK=$1
  touch "$AK"
  if [ -z "$HOST_PUB" ]; then
    # Reuse the key of an earlier install (new or old marker).
    HOST_PUB=$(awk '/ hatchery-host$/ || / hatchery-manage$/ { for (i = 1; i < NF; i++) if ($i ~ /^(ssh-ed25519|ecdsa-sha2-)/) { print $i, $(i + 1); exit } }' "$AK")
    [ -n "$HOST_PUB" ] || { echo "no hatchery host key given and none installed yet: sudo sh install.sh '<contents of ios_manage_ed25519.pub>'" >&2; exit 1; }
  fi
  set -f
  # shellcheck disable=SC2086
  set -- $HOST_PUB
  set +f
  case "${1:-}" in ssh-ed25519 | ecdsa-sha2-*) ;; *) echo "not a public key: $HOST_PUB" >&2; exit 1 ;; esac
  case "${2:-}" in "" | *[!A-Za-z0-9+/=]*) echo "not a public key: $HOST_PUB" >&2; exit 1 ;; esac
  line=$(printf 'restrict,command="/usr/local/bin/hatchery-sim-shell" %s %s hatchery-host' "$1" "$2")
  if [ "$(cat "$AK")" = "$line" ]; then
    echo "authorized_keys: already only the hatchery host key"
    return 0
  fi
  removed=$(grep -c -v -x -F -e "$line" -e "" "$AK" || true)
  bak="$AK.bak-$(date +%Y%m%d-%H%M%S)"
  cp -p "$AK" "$bak"
  printf '%s\n' "$line" > "$AK.new"
  chmod 600 "$AK.new"
  mv -f "$AK.new" "$AK"
  echo "authorized_keys: only the hatchery host key now (restricted to hatchery-sim-shell); removed $removed other line(s), old file: $bak"
  grep -v -x -F -e "$line" -e "" "$bak" | awk '{ print "  removed: " $NF }' || true
}

if [ -n "$KEYS_ONLY" ]; then
  write_authorized_keys "${HATCHERY_SIM_AUTHORIZED_KEYS:?set HATCHERY_SIM_AUTHORIZED_KEYS}"
  exit 0
fi

[ "$(id -u)" = 0 ] || { echo "run with sudo" >&2; exit 1; }
id "$SIM_USER" >/dev/null 2>&1 || { echo "user $SIM_USER does not exist" >&2; exit 1; }
SIM_HOME=$(dscl . -read "/Users/$SIM_USER" NFSHomeDirectory 2>/dev/null | awk '{print $2}')
[ -n "$SIM_HOME" ] || SIM_HOME=/Users/$SIM_USER
SIM_GROUP=$(id -gn "$SIM_USER")

mkdir -p /usr/local/bin /usr/local/etc
for f in hatchery-sim hatchery-sim-shell; do
  install -m 755 -o root "$HERE/$f" "/usr/local/bin/$f"
done
# Management forced command of the old per-drone-key design.
rm -f /usr/local/bin/hatchery-sim-keys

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

# The hatchery host key: the only line, may only run hatchery-sim-shell.
SSH_DIR=$SIM_HOME/.ssh
mkdir -p "$SSH_DIR"
write_authorized_keys "$SSH_DIR/authorized_keys"
chown -R "$SIM_USER:$SIM_GROUP" "$SSH_DIR"
chmod 700 "$SSH_DIR"
chmod 600 "$SSH_DIR/authorized_keys"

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

echo "installed: hatchery-sim, hatchery-sim-shell, hatchery-sim-reap (launchd every 5 min)"
echo "check: sudo -u $SIM_USER -H env HATCHERY_DRONE=test /usr/local/bin/hatchery-sim status"
