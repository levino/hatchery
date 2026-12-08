#!/usr/bin/env bash
# Builds the hatchery-compute worker snapshot on Hetzner Cloud.
#
#   HCLOUD_TOKEN=... ./build.sh [extra packer args, e.g. -var server_type=cpx22]
#
# Prints the snapshot id and the config.json line to use it.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$here"

if ! command -v packer >/dev/null 2>&1; then
  echo "packer is not installed: https://developer.hashicorp.com/packer/install" >&2
  echo "(or run it via docker: hashicorp/packer)" >&2
  exit 1
fi
if ! command -v jq >/dev/null 2>&1; then
  echo "jq is required to read packer's manifest" >&2
  exit 1
fi
if [ -z "${HCLOUD_TOKEN:-}" ] && [[ " $* " != *"hcloud_token="* ]]; then
  echo "HCLOUD_TOKEN is not set (Hetzner Cloud project token, read/write)" >&2
  exit 1
fi

rm -f manifest.json
packer init .
packer validate "$@" .
packer build -color=false "$@" .

# manifest artifact_id for hcloud is the snapshot id.
snapshot_id="$(jq -r '.last_run_uuid as $u | .builds[] | select(.packer_run_uuid == $u) | .artifact_id' manifest.json | tail -n1)"
if [ -z "$snapshot_id" ] || [ "$snapshot_id" = "null" ]; then
  echo "build finished but no snapshot id found in manifest.json" >&2
  exit 1
fi

cat <<MSG

Snapshot id: $snapshot_id

Set in hatchery's config.json:
  "compute": { "image": "$snapshot_id" }

(merge "image" into the existing "compute" block, then rebuild/restart creds:
 docker compose up -d --build creds)
MSG
