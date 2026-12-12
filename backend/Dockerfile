# Legacy standalone backend. Build from the repository root.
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
RUN npm ci --workspace=backend --include-workspace-root --omit=dev --no-fund --no-audit

FROM base
RUN apt-get update && apt-get install -y --no-install-recommends wget ffmpeg \
    && rm -rf /var/lib/apt/lists/* && sh /usr/local/sbin/remove-g3
COPY --from=build /app/ ./
COPY backend/ ./backend/
COPY scripts/ ./scripts/
COPY config/ ./config/
COPY shared/ ./shared/
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3001
EXPOSE 3001
WORKDIR /app/backend
CMD ["node", "--import", "tsx", "src/server.ts"]
