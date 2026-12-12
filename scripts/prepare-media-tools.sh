#!/usr/bin/env bash
# Install private Linux x86_64 tools only when the deployment host lacks them.
# Both the archive and the cached binaries are pinned. No root access required.
set -euo pipefail
umask 077
[[ $(uname -sm) == 'Linux x86_64' ]] || { echo 'Install FFmpeg and FFprobe for this host.' >&2; exit 1; }
base=ffmpeg-n8.1.4-18-g22b33bc196-linux64-gpl-8.1
url=https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-12-11-12-45/$base.tar.xz
archive_sha=9077fa82c2d54c6322c0d094ae4a174efd423e87acebe8653fe5e8de989f0911
releases="${GALLERIA_INSTALL_DIR:?}/.releases"
[[ ! -L "$releases" ]] || { echo 'Unexpected symlink in the release path.' >&2; exit 1; }
mkdir -p "$releases"
tools="$releases/media-${archive_sha:0:16}"

verify_tools() (
    cd "$1"
    [[ ! -L bin && ! -L bin/ffmpeg && ! -L bin/ffprobe ]] || exit 1
    sha256sum --check --status <<'HASHES'
80d6d2618a8ed1e478bf00d20b3bde9b7052110693205073337127661d2786aa  bin/ffmpeg
57c6309f68469d8337bc4ae8037660d3197d801af50cd2e269be075c28e6c7d9  bin/ffprobe
HASHES
)

if [[ ! -e "$tools" && ! -L "$tools" ]]; then
    stage=$(mktemp -d "$releases/.media-XXXXXXXX")
    trap 'rm -rf -- "$stage"' EXIT
    echo 'Preparing private FFmpeg and FFprobe for Galleria' >&2
    curl --proto '=https' --proto-redir '=https' --retry 3 --fail --silent --show-error --location \
        --connect-timeout 15 --max-time 300 "$url" -o "$stage/archive.tar.xz"
    (
        cd "$stage"
        echo "$archive_sha  archive.tar.xz" | sha256sum --check --status
        tar -xJf archive.tar.xz --no-same-owner "$base/bin/ffmpeg" "$base/bin/ffprobe" "$base/LICENSE.txt"
        chmod 700 "$base/bin/ffmpeg" "$base/bin/ffprobe"
        verify_tools "$base"
        mv -T "$base" "$tools"
    )
fi
[[ ! -L "$tools" ]]
verify_tools "$tools"
"$tools/bin/ffmpeg" -version >/dev/null
"$tools/bin/ffprobe" -version >/dev/null
printf '%s\n' "$tools/bin"
