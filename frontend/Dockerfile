# Standalone frontend image. Build from the repository root with -f frontend/Dockerfile.
# Set BACKEND_INTERNAL_URL=http://backend:3001 for the backend container.
FROM node:22-bookworm-slim AS base
COPY security/remove-g3.sh /usr/local/sbin/remove-g3
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates openssl \
    && rm -rf /var/lib/apt/lists/* && sh /usr/local/sbin/remove-g3
ENV NODE_OPTIONS=--use-openssl-ca SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
WORKDIR /app
COPY package.json package-lock.json ./
COPY backend/package.json ./backend/
COPY frontend/package.json ./frontend/

FROM base AS build
RUN npm ci --ignore-scripts --include=dev --no-fund --no-audit
COPY frontend/ ./frontend/
COPY shared/ ./shared/
COPY scripts/generate-favicons.js ./scripts/
COPY config/icons/ ./config/icons/
RUN npm run generate-favicons && npm run build --workspace=frontend

FROM base
RUN npm ci --workspace=frontend --omit=dev --ignore-scripts --no-fund --no-audit
COPY --from=build /app/frontend/dist ./frontend/dist
COPY config/icons/ ./config/icons/
COPY frontend/server.js frontend/logger.js frontend/proxy.js ./frontend/
COPY shared/ ./shared/
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
# Use the same runtime UID as the backend to read its private config volume.
EXPOSE 3000
CMD ["node", "frontend/server.js"]
