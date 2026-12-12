#!/bin/sh
set -eu
: "${DATA_DIR:?Set DATA_DIR to the Galleria data directory}"
# A partial download must never be mistaken for a usable database.
if [ ! -s "$DATA_DIR/GeoLite2-City.mmdb" ]; then
    geo_tmp=$(mktemp -d "$DATA_DIR/.geoip.XXXXXXXX")
    trap 'rm -rf -- "$geo_tmp"' EXIT
    if curl -fsSL --max-time 20 --proto '=https' "https://download.db-ip.com/free/dbip-city-lite-$(date +%Y-%m).mmdb.gz" -o "$geo_tmp/city.gz" \
        && gzip -dc "$geo_tmp/city.gz" > "$geo_tmp/city.mmdb" \
        && [ -s "$geo_tmp/city.mmdb" ]; then
        mv -f "$geo_tmp/city.mmdb" "$DATA_DIR/GeoLite2-City.mmdb"
    else
        echo "GeoIP unavailable. Location lookup will be disabled." >&2
    fi
    rm -rf -- "$geo_tmp"
    trap - EXIT
fi
