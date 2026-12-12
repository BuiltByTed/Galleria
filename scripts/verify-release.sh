#!/usr/bin/env bash
# Publishing is a separate, explicit operation. Prevent stale builds and
# accidental replacement of the last working image during a rolled-back deploy.
set -euo pipefail
revision=$(git rev-parse HEAD)
test "$revision" = "$GITHUB_SHA"
version=$(jq -er .version package.json)
for origin in https://tedcharles.net https://api.tedcharles.net; do
curl --fail --silent --show-error --max-time 20 --retry 3 \
    "$origin/api/health?release=$revision" |
    jq -e --arg sha "$revision" --arg version "$version" \
        '.runtime=="rust" and .status=="ok" and .revision==$sha and .version==$version' >/dev/null
curl --fail --silent --show-error --max-time 20 --retry 3 \
    "$origin/api/albums" | jq -e '.albums | type=="array"' >/dev/null
done
echo "Public gallery verified at $revision (v$version)"
