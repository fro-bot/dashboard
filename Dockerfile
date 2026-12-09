# ── Bun toolchain stage ───────────────────────────────────────────────────────
# Digest-pinned multi-arch index. The bare version tag must equal package.json
# packageManager (enforced by test/bun-version-pin.test.ts). Only the bun binary
# is copied out of this stage; nothing from it reaches the runtime image.
FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS bun

# ── Builder stage ─────────────────────────────────────────────────────────────
FROM node:24-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7 AS builder

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun

WORKDIR /app

# Copy manifests first for layer caching.
COPY package.json bun.lock bunfig.toml ./

# Install ALL deps (including devDependencies) for the build step
RUN bun install --frozen-lockfile

# Copy web workspace source
COPY web/ ./web/

# Build the SPA — emits hashed assets to web/dist/
ARG DASHBOARD_VERSION=dev
ENV VITE_DASHBOARD_VERSION=$DASHBOARD_VERSION
RUN bun run build:web

# ── Production dependency stage ───────────────────────────────────────────────
FROM node:24-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7 AS prod-deps

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun

WORKDIR /app

# Copy manifests for prod-only install.
COPY package.json bun.lock bunfig.toml ./

# Install the root package's production deps only (frozen lockfile) — NO dev deps,
# NO build tools, NO lifecycle scripts.
RUN bun install --production --frozen-lockfile --ignore-scripts

# ── Runtime stage ─────────────────────────────────────────────────────────────
FROM node:24-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7

WORKDIR /app

# Debian's security archive ships fixes before the node base tag is rebuilt (libzstd1 for
# CVE-2026-124851, then libssl3t64/openssl-provider-legacy 3.5.10 for CVE-2026-107494 and
# CVE-2026-124709), and the release Trivy gate fails on any fixable HIGH/CRITICAL. Upgrade
# every package already in the base so the image carries each published Debian fix at build
# time. `upgrade` never installs or removes packages. Only this stage ships.
# test/dockerfile-boundary.test.ts keeps this upgrade in the runtime stage.
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*

# Copy only the production dependency tree. Package manifests and package-manager
# state never enter the final image.
COPY --from=prod-deps /app/node_modules/ ./node_modules/

# Copy source (backend runtime — Node 24 strip-only, no build step)
COPY src/ ./src/
COPY public/ ./public/

# Copy prebuilt SPA assets from builder stage
COPY --from=builder /app/web/dist/ ./web/dist/

# Mark this as a production runtime so NODE_ENV-gated guards (e.g. devAutoLogin)
# fire correctly. The builder stage intentionally does NOT set this so bun install
# and bun run build:web run with full dev-dep access.
ENV NODE_ENV=production

# Remove package-manager binaries, shims, and caches (inherited from the Node base
# image, or left by Bun) before handing the filesystem to the unprivileged runtime user.
RUN rm -rf \
      /usr/local/bin/npm \
      /usr/local/bin/npx \
      /usr/local/bin/pnpm \
      /usr/local/bin/pnpx \
      /usr/local/bin/corepack \
      /usr/local/bin/yarn \
      /usr/local/bin/yarnpkg \
      /usr/local/bin/bun \
      /usr/local/bin/bunx \
      /usr/local/lib/node_modules/npm \
      /usr/local/lib/node_modules/corepack \
      /root/.cache \
      /root/.npm \
      /root/.local/share/pnpm \
      /root/.bun \
      /usr/local/share/.cache

USER node

EXPOSE 3000

CMD ["node", "src/server.ts"]
