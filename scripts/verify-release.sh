#!/usr/bin/env bash
# Verify from the gallery's own network before handing a release to a hosted builder.
# Do not require jq or a Node runtime on the production host.
set -euo pipefail
test "$(git rev-parse HEAD)" = "$GITHUB_SHA"
python3 - <<'PY'
from http.client import HTTPSConnection
import json
import os
from pathlib import Path
import time

revision = os.environ['GITHUB_SHA']
version = json.loads(Path('package.json').read_text())['version']


def request(host, path):
    conn = HTTPSConnection(host, timeout=15)
    try:
        conn.request('GET', path, headers={'Cache-Control': 'no-cache'})
        response = conn.getresponse()
        if response.status != 200:
            raise RuntimeError(f'{host}{path} returned HTTP {response.status}')
        return json.load(response)
    finally:
        conn.close()


for host in ('tedcharles.net', 'api.tedcharles.net'):
    for attempt in range(3):
        try:
            health = request(host, '/api/health?release=' + revision)
            albums = request(host, '/api/albums')
            if (health.get('runtime'), health.get('status'), health.get('revision'),
                health.get('version')) != ('rust', 'ok', revision, version):
                raise RuntimeError(f'{host} is not serving the requested release')
            if not isinstance(albums.get('albums'), list):
                raise RuntimeError(f'{host} did not return an album list')
            print(f'Verified {host} v{version} at {revision}')
            break
        except (OSError, RuntimeError, ValueError):
            if attempt == 2:
                raise
            time.sleep(5)
PY
