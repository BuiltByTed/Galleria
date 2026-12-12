#!/usr/bin/env bash
# Run from the target checkout. Branch selection is the caller's responsibility.
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

# Never stop unrelated listeners or another deployment using the same PM2 names.
# Only emit numeric IDs, as the full PM2 process list may contain credentials.
galleria_processes() {
    pm2 jlist | node -e '
        const path = require("node:path");
        const processes = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
        const ids = [];
        for (const name of ["backend", "frontend"]) {
            const matches = processes.filter(p => p.name === name);
            if (matches.length > 1 || matches.some(p =>
                p.pm2_env.pm_cwd !== path.resolve(name) || !Number.isInteger(p.pm_id))) {
                console.error("PM2 name conflict for " + name + ". Check pm2 list.");
                process.exit(1);
            }
            if (process.argv[1] === "online" && matches[0]?.pm2_env.status !== "online") {
                process.exit(1);
            }
            if (matches.length) ids.push(matches[0].pm_id);
        }
        process.stdout.write(ids.join("\n"));
    ' "$1"
}

pm2 ping >/dev/null
galleria_processes check >/dev/null
node scripts/validate-translations.js
npm ci --include=dev
# Parse dotenv as data. Shell expansion of secrets or other .env values is unsafe.
DATA_DIR=$(node -e 'require("dotenv").config({quiet: true}); process.stdout.write(require("node:path").resolve(process.env.DATA_DIR || "data"))')
export DATA_DIR
mkdir -p "$DATA_DIR"/{photos,optimized/{thumbnail,modal,download},video,logs}
node scripts/run-all-migrations.js
sh scripts/download-geoip.sh
if [[ -f "$DATA_DIR/config.json" && -n "$(find "$DATA_DIR/photos" -mindepth 1 -maxdepth 1 -type d -print -quit)" ]]; then
    node scripts/optimize_all_images.js
fi

npm run build
if [[ -f "$DATA_DIR/config.json" && -f "$DATA_DIR/gallery.db" ]]; then
    node -r dotenv/config scripts/generate-homepage-html.js || echo "Using dynamic homepage." >&2
fi

# Fork-mode reloads can retain a stale executable (npx) or removed domain
# overrides. Recreate only this checkout's workers after a successful build.
rm -f -- ecosystem.config.cjs
cp ecosystem.local.cjs ecosystem.config.cjs
ids=$(galleria_processes check)
if [[ -n "$ids" ]]; then
    while IFS= read -r id; do pm2 delete "$id"; done <<< "$ids"
fi
pm2 start ecosystem.config.cjs

# Require both processes and an actual response through the frontend proxy.
for attempt in {1..20}; do
    if galleria_processes online >/dev/null &&
        curl --noproxy '*' -fsS --max-time 3 http://127.0.0.1:3000/api/health |
        node -e 'if (JSON.parse(require("node:fs").readFileSync(0, "utf8")).status !== "ok") process.exit(1)'; then
        pm2 save
        node scripts/check-version-update.js || echo "Version notification failed." >&2
        echo "Galleria is online."
        exit 0
    fi
    sleep 1
done
echo "Galleria health check failed. Check the backend and frontend logs." >&2
exit 1
