FROM node:26-bookworm-slim AS dependencies
WORKDIR /app
ENV PUPPETEER_SKIP_DOWNLOAD=true NEXT_TELEMETRY_DISABLED=1
# Native SQLite and Argon2 modules can fall back to building from source.
# hadolint ignore=DL3008
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY .npmrc package.json package-lock.json ./
COPY apps/backend/package.json apps/backend/
COPY apps/frontend/package.json apps/frontend/
COPY scripts/check-lockfile.mjs scripts/
RUN node scripts/check-lockfile.mjs && npm ci --workspace apps/backend

FROM dependencies AS build
COPY apps/backend/ apps/backend/
RUN SECUREDESK_STANDALONE=1 npm run build --workspace apps/backend

FROM dependencies AS db-tools
ENV NPM_CONFIG_CACHE=/tmp/npm
COPY apps/backend/ apps/backend/
COPY deploy/containers/init-demo-secrets.mjs /app/deploy/containers/
RUN install -d -m 0700 -o node -g node /data /data/audit /data/alerts /app/apps/backend/.local /postgres-secrets /app-secrets /migrator-secrets
USER 1000:1000

FROM debian:bookworm-slim AS runtime
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000
WORKDIR /app
# The standalone server needs Node and its traced modules, without npm or build tools.
COPY --from=dependencies /usr/local/bin/node /usr/local/bin/node
COPY --from=build --chown=1000:1000 /app/apps/backend/.next/standalone ./
# Pick up security fixes when the Debian slim base has not been refreshed yet.
# hadolint ignore=DL3008
RUN apt-get update && apt-get install -y --no-install-recommends --only-upgrade \
      bsdutils libblkid1 libc-bin libc6 libmount1 libpam-modules libpam-modules-bin \
      libpam-runtime libpam0g libsmartcols1 libuuid1 libzstd1 mount util-linux util-linux-extra zlib1g \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -m 0700 -o 1000 -g 1000 /data /data/audit /data/alerts
USER 1000:1000
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "--env-file-if-exists=/app-secrets/application.env", "apps/backend/server.js"]
