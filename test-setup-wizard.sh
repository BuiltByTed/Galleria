#!/usr/bin/env bash
# Exercise the native server and a fresh client build in a temporary gallery.
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
case "$#:${1:-}" in
    0:) ;;
    1:--force) npm ci --include=dev ;;
    *) echo "Usage: $0 [--force]" >&2; exit 2 ;;
esac

# Keep the test away from live data, existing frontend assets and .env files.
workspace=$(mktemp -d "${TMPDIR:-/tmp}/galleria-wizard.XXXXXXXX")
trap 'rm -r -- "$workspace"' EXIT
GALLERIA_ROOT=$(cd "$workspace" && pwd -P)
export GALLERIA_ROOT DATA_DIR="$GALLERIA_ROOT/data"
mkdir -p "$DATA_DIR" "$GALLERIA_ROOT/config"
cp -R config/icons "$GALLERIA_ROOT/config/"
npm run build --workspace=frontend -- --outDir "$GALLERIA_ROOT/frontend/dist"

export PORT=3000 BACKEND_PORT=3001 BIND_HOST=127.0.0.1
export DOMAIN="http://$BIND_HOST:$PORT" FRONTEND_DOMAIN= BACKEND_DOMAIN= API_URL=
export ALLOWED_ORIGINS= TRUSTED_PROXIES=none GALLERIA_INSTALL_ANALYTICS=false
export GALLERIA_DISABLE_BACKGROUND=1 GALLERIA_SUPERVISED=0
echo "Temporary setup wizard at $DOMAIN"
echo "Test data in $DATA_DIR will be deleted when you stop the server."
cargo run --locked --manifest-path backend/Cargo.toml --bin galleria -- serve
