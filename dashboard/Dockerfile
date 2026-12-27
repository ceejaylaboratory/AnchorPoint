# =============================================================================
# Stage 1: builder — Node.js build environment (never ships to production)
# Build context: repository root (.)
# =============================================================================
FROM node:20-alpine@sha256:fb4cd12c85ee03686f6af5362a0b0d56d50c58a04632e6c0fb8363f609372293 AS builder

WORKDIR /app

# Copy root & workspace manifests first for deterministic workspace resolution and caching.
COPY package.json package-lock.json ./
COPY dashboard/package.json ./dashboard/package.json
COPY backend/package.json ./backend/package.json
COPY demo/package.json ./demo/package.json

# Install dashboard workspace dependencies (including devDependencies for Vite build).
RUN npm ci -w dashboard --ignore-scripts --no-audit --no-fund

# Copy dashboard source after dependency layer to preserve cache.
COPY dashboard/ ./dashboard/

# Compile TypeScript and bundle static assets -> dashboard/dist/.
RUN npm run build -w dashboard

# =============================================================================
# Stage 2: runner — unprivileged nginx serves only static assets on port 8080
# Both master and worker processes run as non-root UID 101.
# =============================================================================
FROM nginxinc/nginx-unprivileged:1.27-alpine@sha256:65e3e85dbaed8ba248841d9d58a899b6197106c23cb0ff1a132b7bfe0547e4c0 AS runner

# Remove default placeholder HTML and copy custom SPA nginx config (listens on 8080).
USER root
RUN rm -rf /usr/share/nginx/html/*
COPY --chown=101:101 dashboard/nginx.conf /etc/nginx/conf.d/default.conf
COPY --chown=101:101 --from=builder /app/dashboard/dist /usr/share/nginx/html
RUN chmod -R 755 /usr/share/nginx/html

# Explicit numeric non-root UID (nginx user in nginx-unprivileged image).
USER 101

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:8080/health || exit 1

CMD ["nginx", "-g", "daemon off;"]
