#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")"

# Preserve the original Unraid /app/data mount and explicit /data deployments.
export DATA_DIR="${DATA_DIR:-/app/data}"
mkdir -p "$DATA_DIR"
DATA_DIR=$(cd "$DATA_DIR" && pwd -P)
mkdir -p "$DATA_DIR/photos" "$DATA_DIR/optimized" "$DATA_DIR/logs" "$DATA_DIR/video"

# Never serve a partially migrated database or generate caches from old tables.
node scripts/run-all-migrations.js
if [ -f "$DATA_DIR/config.json" ] && [ -f "$DATA_DIR/gallery.db" ]; then
    if ! node scripts/generate-static-json.js || ! node scripts/generate-homepage-html.js; then
        echo "Static generation failed. Falling back to dynamic rendering." >&2
    fi
fi

sh scripts/download-geoip.sh

# PID 1 must handle Docker's SIGTERM and forward it to both workers.
exec pm2-runtime start ecosystem.config.cjs
