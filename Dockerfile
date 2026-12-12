# Combined frontend and backend. Keep the legacy /app/data mount and the
# Debian FFmpeg build for NVIDIA systems.
FROM node:22-bookworm-slim AS base
COPY security/remove-g3.sh /usr/local/sbin/remove-g3
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates openssl \
    && rm -rf /var/lib/apt/lists/* && sh /usr/local/sbin/remove-g3
ENV NODE_OPTIONS=--use-openssl-ca SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
WORKDIR /app

FROM base AS build
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY backend/package.json ./backend/
COPY frontend/package.json ./frontend/
RUN npm ci --include=dev --no-fund --no-audit
COPY backend/ ./backend/
COPY frontend/ ./frontend/
COPY scripts/ ./scripts/
COPY config/ ./config/
COPY shared/ ./shared/
RUN npm run generate-favicons && npm run build --workspace=frontend \
    && npm prune --omit=dev --ignore-scripts --no-fund --no-audit \
    && node --import tsx -e "require('sharp'); new (require('better-sqlite3'))(':memory:').close()"

FROM base
RUN apt-get update && apt-get install -y --no-install-recommends curl ffmpeg \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global --no-fund --no-audit pm2@7.1.2 \
    && npm cache clean --force && sh /usr/local/sbin/remove-g3
ENV NODE_ENV=production
COPY --from=build /app/ ./
COPY start-docker.sh ./
COPY ecosystem.docker.cjs ./ecosystem.config.cjs
RUN chmod +x ./start-docker.sh
EXPOSE 3000 3001
CMD ["./start-docker.sh"]
