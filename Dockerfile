# Build the browser client and native server separately. Registry mirrors can
# override these image references without changing the pinned content.
ARG GALLERIA_REVISION=local
ARG NODE_IMAGE=node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
ARG RUST_IMAGE=rust:1.98.0-bookworm@sha256:82150a52ec202c1b14d7817e14516c392bb7f5cfebd88f1ed531cb37ebd39922
ARG RUNTIME_IMAGE=debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

FROM ${RUNTIME_IMAGE} AS runtime-base
COPY security/remove-g3.sh /usr/local/sbin/remove-g3
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates openssl curl ffmpeg \
    && rm -rf /var/lib/apt/lists/* \
    && sh /usr/local/sbin/remove-g3 \
    && ffmpeg -version && ffprobe -version
# rustls-native-certs reads this bundle for both HTTPS and SMTP.
ENV SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt

FROM ${NODE_IMAGE} AS client
WORKDIR /app
COPY --from=runtime-base /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
ENV NODE_OPTIONS=--use-openssl-ca SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
COPY package.json package-lock.json ./
COPY frontend/package.json ./frontend/
RUN npm ci --include=dev --no-fund --no-audit
COPY frontend/ ./frontend/
COPY shared/ ./shared/
COPY config/icons/ ./config/icons/
RUN npm run build && test -s frontend/dist/index.html

FROM ${RUST_IMAGE} AS server
WORKDIR /app
COPY --from=runtime-base /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
ENV CARGO_HTTP_CAINFO=/etc/ssl/certs/ca-certificates.crt
COPY backend/Cargo.toml backend/Cargo.lock ./backend/
COPY backend/src/ ./backend/src/
COPY backend/public/ ./backend/public/
COPY config/config.defaults.json ./config/
COPY config/icons/ ./config/icons/
ARG GALLERIA_REVISION
# BuildKit caches dependencies between builds without putting them in the image.
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/app/backend/target,sharing=locked \
    cargo build --locked --release --manifest-path backend/Cargo.toml \
    && install -m 0755 backend/target/release/galleria /usr/local/bin/galleria

FROM runtime-base
ARG GALLERIA_REVISION
LABEL org.opencontainers.image.revision="${GALLERIA_REVISION}"
WORKDIR /app
ENV GALLERIA_ROOT=/app DATA_DIR=/app/data BIND_HOST=0.0.0.0
COPY --from=server /usr/local/bin/galleria /usr/local/bin/galleria
COPY --from=client /app/frontend/dist/ ./frontend/dist/
COPY config/config.defaults.json ./config/
COPY config/icons/ ./config/icons/
COPY backend/public/ ./backend/public/
COPY --chmod=0755 start-docker.sh ./
RUN test -x /usr/local/bin/galleria && ! command -v node && ! command -v npm
EXPOSE 3000 3001
ENTRYPOINT ["/app/start-docker.sh"]
CMD ["serve"]
