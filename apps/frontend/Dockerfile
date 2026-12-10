FROM node:26-bookworm-slim AS build
WORKDIR /app
ENV PUPPETEER_SKIP_DOWNLOAD=true
COPY .npmrc package.json package-lock.json ./
COPY apps/backend/package.json apps/backend/
COPY apps/frontend/package.json apps/frontend/
COPY scripts/check-lockfile.mjs scripts/
RUN node scripts/check-lockfile.mjs && npm ci --workspace apps/frontend
COPY apps/frontend/ apps/frontend/
RUN npm run build --workspace apps/frontend

FROM caddy:2.11.9-builder-alpine AS caddy-build
# Use the fixed x/net release until the upstream Caddy image includes it.
RUN XCADDY_SETCAP=0 xcaddy build v2.11.9 --output /usr/bin/caddy \
    --replace golang.org/x/net=golang.org/x/net@v0.62.0

FROM caddy:2.11.9-alpine
# Pick up patched BusyBox and OpenSSL packages from the runtime distribution.
# hadolint ignore=DL3017
RUN apk upgrade --no-cache busybox busybox-binsh libcrypto3 libssl3 ssl_client
COPY --from=caddy-build /usr/bin/caddy /usr/bin/caddy
COPY apps/frontend/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/apps/frontend/dist/frontend/browser /srv
USER 10001:10001
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s \
  CMD ["wget", "-qO", "/dev/null", "http://127.0.0.1:8080/api/health"]
