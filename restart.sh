#!/usr/bin/env bash
# Run from the new source checkout, separate from any live Node checkout.
# On Borg set GALLERIA_INSTALL_DIR=/home/ted/Galleria. The original .env,
# backend/.env, data and Node runtime stay there for rollback.
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

tools=(python3 node npm pm2 flock)
if [[ -z "${GALLERIA_BINARY:-}" ]]; then tools+=(cargo cc); fi
for tool in "${tools[@]}"; do
    command -v "$tool" >/dev/null || { echo "Missing deployment tool: $tool" >&2; exit 1; }
done
export GALLERIA_INSTALL_DIR="${GALLERIA_INSTALL_DIR:-$PWD}"
if ! command -v ffmpeg >/dev/null || ! command -v ffprobe >/dev/null; then
    media_bin=$(flock -o "$GALLERIA_INSTALL_DIR" bash scripts/prepare-media-tools.sh)
    export PATH="$media_bin:$PATH"
fi
ffmpeg -version >/dev/null
ffprobe -version >/dev/null
export GALLERIA_REVISION="${GALLERIA_REVISION:-${GITHUB_SHA:-local}}"
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-2}"
export CARGO_TARGET_DIR="$PWD/backend/target"

# Only the setup process holds the lock. PM2 and its workers must not inherit it.
exec flock -n -o "$GALLERIA_INSTALL_DIR" python3 scripts/deploy-native.py
