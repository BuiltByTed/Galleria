#!/bin/bash
# A successful encoder listing alone does not prove GPU access.
set -euo pipefail

workdir=$(mktemp -d)
trap 'rm -rf -- "$workdir"' EXIT
echo "NVIDIA Hardware Acceleration Diagnostics"
if command -v nvidia-smi >/dev/null 2>&1; then
    nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv,noheader ||
        echo "NVIDIA device query failed"
fi

config_file="${DATA_DIR:-/app/data}/config.json"
if [[ -f "$config_file" ]]; then
    node -e 'const config = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
      console.log("Hardware acceleration enabled", config.environment?.optimization?.video?.hardwareAcceleration === true)' "$config_file"
fi

if ! ffmpeg -hide_banner -encoders 2>/dev/null | grep -F 'h264_nvenc'; then
    echo "FFmpeg does not have an h264_nvenc encoder"
    exit 1
fi
if ! ffmpeg -nostdin -hide_banner -v error -f lavfi -i testsrc=duration=1:size=320x240:rate=30 \
        -pix_fmt yuv420p -c:v h264_nvenc -t 1 "$workdir/test.mp4" 2>&1 | tail -10 ||
        [[ ! -s "$workdir/test.mp4" ]]; then
    echo "NVENC encoding failed. Check NVIDIA drivers and container GPU access."
    exit 1
fi
echo "NVENC test encoding succeeded"
