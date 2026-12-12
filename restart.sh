#!/usr/bin/env bash
# Run from the new source checkout, separate from any live Node checkout.
# On Borg set GALLERIA_INSTALL_DIR=/home/ted/Galleria. The original .env,
# backend/.env, data and Node runtime stay there for rollback.
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

for tool in python3 cargo cc node npm pm2 ffmpeg ffprobe flock; do
    command -v "$tool" >/dev/null || { echo "Missing deployment tool: $tool" >&2; exit 1; }
done
export GALLERIA_INSTALL_DIR="${GALLERIA_INSTALL_DIR:-$PWD}"
export GALLERIA_REVISION="${GALLERIA_REVISION:-${GITHUB_SHA:-local}}"
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-2}"
export CARGO_TARGET_DIR="$PWD/backend/target"

# Only the setup process holds the lock. PM2 and its workers must not inherit it.
exec flock -n -o "$GALLERIA_INSTALL_DIR" python3 scripts/deploy-native.py
