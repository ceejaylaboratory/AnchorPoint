#!/usr/bin/env bash
# Local development bootstrap script.
# Idempotent: safe to re-run at any time.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

log()  { printf '\033[1;34m[bootstrap]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[bootstrap]\033[0m %s\n' "$*" >&2; }
err()  { printf '\033[1;31m[bootstrap]\033[0m %s\n' "$*" >&2; }

require_cmd() {
  local cmd="$1"
  local hint="${2:-}"
  if command -v "$cmd" >/dev/null 2>&1; then
    log "Found $cmd: $(command -v "$cmd")"
  else
    err "Missing prerequisite: $cmd"
    [ -n "$hint" ] && err "  $hint"
    return 1
  fi
}

check_prereqs() {
  local missing=0
  require_cmd node "Install Node.js 18+ from https://nodejs.org/ (or use nvm)." || missing=1
  require_cmd npm "npm ships with Node.js; reinstall Node.js if missing." || missing=1
  require_cmd docker "Install Docker Desktop (Windows/macOS) or Docker Engine (Linux): https://docs.docker.com/get-docker/" || missing=1

  if command -v docker >/dev/null 2>&1; then
    if docker compose version >/dev/null 2>&1; then
      log "Docker Compose (v2 plugin) available"
    elif command -v docker-compose >/dev/null 2>&1; then
      log "Legacy docker-compose available"
    else
      err "Docker Compose not found. Install the Compose plugin or docker-compose."
      missing=1
    fi
  fi

  if [ "$missing" -ne 0 ]; then
    err "Prerequisite check failed. Fix the issues above and re-run."
    exit 1
  fi
}

copy_env_if_missing() {
  local example="$1"
  local target="$2"
  if [ ! -f "$example" ]; then
    warn "No env example at $example; skipping."
    return 0
  fi
  if [ -f "$target" ]; then
    log "Keeping existing $target"
  else
    cp "$example" "$target"
    log "Created $target from $example"
  fi
}

install_deps() {
  local dir="$1"
  local label="$2"
  if [ ! -f "$dir/package.json" ]; then
    warn "No package.json in $dir; skipping $label install."
    return 0
  fi
  if [ -d "$dir/node_modules" ]; then
    log "$label dependencies already installed (node_modules present); skipping."
    return 0
  fi
  log "Installing $label dependencies in $dir ..."
  (cd "$dir" && npm install)
}

start_services() {
  local compose_file=""
  for candidate in docker-compose.yml docker-compose.yaml compose.yml compose.yaml; do
    if [ -f "$ROOT_DIR/$candidate" ]; then
      compose_file="$candidate"
      break
    fi
  done

  if [ -z "$compose_file" ]; then
    warn "No docker-compose file found at repo root; skipping service startup."
    return 0
  fi

  log "Starting services via $compose_file ..."
  if docker compose version >/dev/null 2>&1; then
    docker compose -f "$compose_file" up -d
  else
    docker-compose -f "$compose_file" up -d
  fi
  log "Services started."
}

main() {
  log "Bootstrapping local development environment in $ROOT_DIR"
  check_prereqs

  copy_env_if_missing "$ROOT_DIR/.env.example" "$ROOT_DIR/.env"
  copy_env_if_missing "$ROOT_DIR/backend/.env.example" "$ROOT_DIR/backend/.env"
  copy_env_if_missing "$ROOT_DIR/dashboard/.env.example" "$ROOT_DIR/dashboard/.env"

  install_deps "$ROOT_DIR/backend" "backend"
  install_deps "$ROOT_DIR/dashboard" "dashboard"

  start_services

  log "Bootstrap complete. Run 'make dev' (or 'npm run dev') to start developing."
}

main "$@"