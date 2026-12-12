#!/usr/bin/env bash
# Open a fresh setup wizard without moving an existing installation, dropping
# the lockfile or touching other applications managed by PM2.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
case "${1:-}" in
    --force) npm ci --include=dev ;;
    '') ;;
    *) echo "Usage: $0 [--force]" >&2; exit 2 ;;
esac

# The wizard is a temporary test. Once it exits only the directory created by
# this invocation is removed, including any photos uploaded during the test.
DATA_DIR=$(mktemp -d "${TMPDIR:-/tmp}/galleria-wizard.XXXXXXXX")
export DATA_DIR
trap 'rm -rf -- "$DATA_DIR"' EXIT
export GALLERIA_INSTALL_ANALYTICS=false HOST=127.0.0.1
export DOMAIN=http://localhost:3000 FRONTEND_DOMAIN= BACKEND_DOMAIN= API_URL= BACKEND_INTERNAL_URL=http://127.0.0.1:3001
echo "Temporary setup wizard at http://localhost:3000"
echo "Test data in $DATA_DIR will be deleted when you stop the server."
npm run dev
