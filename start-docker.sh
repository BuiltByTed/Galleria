#!/bin/sh
set -eu
umask 077

# Existing Unraid installations mount /app/data. Compose sets DATA_DIR=/data.
# The server bootstraps directories and runs migrations before it starts serving.
export GALLERIA_ROOT="${GALLERIA_ROOT:-/app}"
export DATA_DIR="${DATA_DIR:-$GALLERIA_ROOT/data}"
export BIND_HOST="${BIND_HOST:-0.0.0.0}"
cd "$GALLERIA_ROOT"

# Older compose files used PORT for the API while the WebUI stayed on 3000.
if [ "${PORT:-}" = 3001 ] && [ -z "${BACKEND_PORT:-}" ]; then
    export PORT=3000 BACKEND_PORT=3001
fi
if [ "$#" -eq 0 ]; then set -- serve; fi
exec /usr/local/bin/galleria "$@"
