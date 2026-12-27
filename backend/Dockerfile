# =============================================================================
# Stage 1: builder — installs backend workspace deps & compiles TypeScript
# Build context: repository root (.) so root npm workspace lockfile & tools/
# are available without duplicating package-lock.json inside backend/.
# =============================================================================
FROM node:20-alpine@sha256:fb4cd12c85ee03686f6af5362a0b0d56d50c58a04632e6c0fb8363f609372293 AS builder

WORKDIR /app

# Copy root & workspace dependency manifests first to maximise layer-cache reuse.
COPY package.json package-lock.json ./
COPY backend/package.json ./backend/package.json
COPY dashboard/package.json ./dashboard/package.json
COPY demo/package.json ./demo/package.json

# Install backend workspace dependencies (including devDependencies for build).
# --ignore-scripts prevents arbitrary postinstall code from running before source copy.
RUN npm ci -w backend --ignore-scripts --no-audit --no-fund

# Copy backend source and shared env validator after dependency install.
COPY backend/ ./backend/
COPY tools/validate-env.js ./tools/validate-env.js

# Compile TypeScript -> backend/dist/ and generate Prisma client.
# Stage the generated .prisma directory while verifying it was actually produced.
RUN npm run build -w backend \
 && npm run prisma:generate -w backend \
 && if [ -d /app/backend/node_modules/.prisma ]; then \
      cp -a /app/backend/node_modules/.prisma /app/.prisma-generated; \
    elif [ -d /app/node_modules/.prisma ]; then \
      cp -a /app/node_modules/.prisma /app/.prisma-generated; \
    else \
      echo "ERROR: generated .prisma directory not found" >&2; exit 1; \
    fi

# =============================================================================
# Stage 2: prod-deps — clean production-only npm workspace node_modules hierarchy
# Preserves BOTH /app/node_modules and /app/backend/node_modules without
# flattening so workspace-local versions (e.g. express@4, dotenv@16, @prisma/client)
# never overwrite root hoisted versions.
# =============================================================================
FROM node:20-alpine@sha256:fb4cd12c85ee03686f6af5362a0b0d56d50c58a04632e6c0fb8363f609372293 AS prod-deps

WORKDIR /app

COPY package.json package-lock.json ./
COPY backend/package.json ./backend/package.json
COPY dashboard/package.json ./dashboard/package.json
COPY demo/package.json ./demo/package.json
COPY backend/prisma ./backend/prisma

RUN npm ci -w backend --omit=dev --ignore-scripts --no-audit --no-fund \
 && mkdir -p /app/backend/node_modules

# Place generated .prisma next to the installed @prisma/client package.
COPY --from=builder /app/.prisma-generated /app/.prisma-generated
RUN if [ -d /app/backend/node_modules/@prisma/client ]; then \
      mv /app/.prisma-generated /app/backend/node_modules/.prisma; \
    else \
      mv /app/.prisma-generated /app/node_modules/.prisma; \
    fi

# =============================================================================
# Stage 3: runner — minimal non-root production image
# Keeps WORKDIR /app so process.cwd()-relative paths (uploads/kyc -> /app/uploads/kyc,
# tools/validate-env.js) remain compatible with read-only rootfs tmpfs mounts
# (/app/uploads), while Node resolves backend/dist/index.js dependencies from
# /app/backend/node_modules first and falls back to /app/node_modules.
# =============================================================================
FROM node:20-alpine@sha256:fb4cd12c85ee03686f6af5362a0b0d56d50c58a04632e6c0fb8363f609372293 AS runner

# Runtime utilities:
#   dumb-init — proper PID-1 signal handling and zombie-process reaping
#   wget      — lightweight health-check probe
RUN apk add --no-cache dumb-init wget

# Dedicated unprivileged user/group (UID/GID 10001 matches Helm runAsUser).
RUN addgroup -S -g 10001 appgroup \
 && adduser -S -D -H -u 10001 -G appgroup appuser

WORKDIR /app

ENV NODE_ENV=production

COPY --chown=10001:10001 --from=prod-deps /app/node_modules            /app/node_modules
COPY --chown=10001:10001 --from=prod-deps /app/backend/node_modules    /app/backend/node_modules
COPY --chown=10001:10001 --from=builder   /app/backend/package.json    /app/backend/package.json
COPY --chown=10001:10001 --from=builder   /app/backend/dist            /app/backend/dist
COPY --chown=10001:10001 --from=builder   /app/backend/prisma          /app/backend/prisma
COPY --chown=10001:10001 --from=builder   /app/tools/validate-env.js   /app/tools/validate-env.js
COPY --chown=10001:10001 --from=builder   /app/backend/docker-entrypoint.sh /app/docker-entrypoint.sh

# Ensure entrypoint is executable and writable mount points exist with appuser ownership.
RUN chmod +x /app/docker-entrypoint.sh \
 && mkdir -p /app/uploads /app/data \
 && chown 10001:10001 /app /app/backend /app/uploads /app/data

# Run as numeric non-root UID (verifiable by Kubernetes runAsNonRoot).
USER 10001

EXPOSE 3002

HEALTHCHECK --interval=30s --timeout=3s --start-period=15s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:3002/health/live || exit 1

ENTRYPOINT ["dumb-init", "--", "./docker-entrypoint.sh"]
CMD ["node", "backend/dist/index.js"]
