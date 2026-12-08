#!/bin/sh
# Build the hatchery environment image. Usage: images/env/build.sh [tag] [extra docker build args...]
# Default tag hatchery-env:latest (what `hatchery env create` uses unless HATCHERY_ENV_IMAGE says otherwise).
set -eu
cd "$(dirname "$0")/../.."
TAG="${1:-hatchery-env:latest}"
[ $# -gt 0 ] && shift
DOCKER_BUILDKIT=1 docker build -f images/env/Dockerfile -t "$TAG" "$@" .
echo "built $TAG"
