#!/usr/bin/env bash
# create-labels.sh — Ensure required GitHub labels exist for AnchorPoint issues
set -euo pipefail

OWNER="ceejaylaboratory"
REPO="AnchorPoint"
TOKEN="${GITHUB_TOKEN:-}"
API="https://api.github.com/repos/${OWNER}/${REPO}/labels"
AUTH_HEADER="Authorization: token ${TOKEN}"

create_label() {
  local name="$1"
  local color="$2"
  local description="$3"

  local payload
  payload=$(jq -n \
    --arg name "$name" \
    --arg color "$color" \
    --arg description "$description" \
    '{name: $name, color: $color, description: $description}')

  local response
  response=$(curl -s -w "\n%{http_code}" -X POST \
    -H "$AUTH_HEADER" \
    -H "Accept: application/vnd.github+json" \
    -H "Content-Type: application/json" \
    "$API" \
    -d "$payload")

  local http_code
  http_code=$(echo "$response" | tail -1)
  local body
  body=$(echo "$response" | head -n -1)

  if [[ "$http_code" == "201" ]]; then
    echo "✅ Label created: ${name}"
  elif [[ "$http_code" == "422" ]]; then
    echo "⚠️  Label already exists: ${name}"
  else
    echo "❌ Failed (HTTP ${http_code}): ${name} — $(echo "$body" | jq -r '.message // .')"
  fi
  sleep 0.5
}

echo "🏷️  Creating GitHub labels..."

create_label "backend"             "0075ca" "Server-side / API / Express"
create_label "frontend"            "e4e669" "Dashboard / React / Vite"
create_label "contracts"           "d93f0b" "Soroban smart contracts (Rust)"
create_label "soroban"             "f9a825" "Stellar Soroban platform"
create_label "infrastructure"      "c5def5" "Infra / Docker / K8s / Terraform"
create_label "database"            "bfd4f2" "Prisma / PostgreSQL / migrations"
create_label "security"            "ee0701" "Security fixes or hardening"
create_label "authentication"      "e11d48" "Auth / JWT / SEP-10"
create_label "sep-6"               "9be9a8" "SEP-6 deposit/withdrawal"
create_label "sep-10"              "0e8a16" "SEP-10 Stellar Web Auth"
create_label "sep-12"              "006b75" "SEP-12 KYC"
create_label "sep-24"              "1d76db" "SEP-24 Interactive flows"
create_label "sep-31"              "5319e7" "SEP-31 Cross-border remittance"
create_label "sep-38"              "fef2c0" "SEP-38 RFQ quotes"
create_label "sep-40"              "fbca04" "SEP-40 Oracle price feed"
create_label "performance"         "0052cc" "Performance optimizations"
create_label "reliability"         "6f42c1" "Reliability / resilience"
create_label "observability"       "84b6eb" "Metrics / tracing / logging"
create_label "monitoring"          "a2eeef" "Monitoring / alerting"
create_label "notifications"       "d4c5f9" "Notification system"
create_label "payments"            "f9d0c4" "Payment processing"
create_label "kyc"                 "e99695" "KYC / identity verification"
create_label "compliance"          "c2e0c6" "Regulatory compliance"
create_label "deployment"          "bfdadc" "Deployment / release"
create_label "ci-cd"               "0075ca" "CI/CD pipelines"
create_label "configuration"       "d4c5f9" "Configuration / env vars"
create_label "developer-experience" "fef2c0" "DX improvements"
create_label "developer-tools"     "e4e669" "Developer tooling"
create_label "defi"                "7057ff" "DeFi features (AMM / staking / etc)"
create_label "staking"             "7057ff" "Staking / yield"
create_label "governance"          "0e8a16" "Governance proposals"
create_label "oracle"              "fbca04" "Price oracle"
create_label "bridge"              "0075ca" "Cross-chain bridge"
create_label "wallet"              "1d76db" "Wallet connection"
create_label "stellar"             "0075ca" "Stellar network / SDK"
create_label "real-time"           "d93f0b" "WebSocket / real-time updates"
create_label "ux"                  "bfd4f2" "User experience"
create_label "accessibility"       "e4e669" "a11y / WCAG"
create_label "responsive"          "f9a825" "Responsive / mobile layout"
create_label "i18n"                "c5def5" "Internationalization"
create_label "navigation"          "9be9a8" "Navigation / routing"
create_label "state-management"    "fef2c0" "Zustand / state"
create_label "reporting"           "e99695" "Reports / exports"
create_label "fees"                "f9d0c4" "Fee calculation / reporting"
create_label "admin"               "d93f0b" "Admin panel / controls"
create_label "feature-flags"       "84b6eb" "Feature flags"
create_label "multisig"            "7057ff" "Multi-signature"
create_label "concurrency"         "ee0701" "Concurrency / race conditions"
create_label "refactor"            "e4e669" "Code refactoring"
create_label "testing"             "0075ca" "Tests / benchmarks"
create_label "documentation"       "cfd3d7" "Documentation"
create_label "critical"            "ee0701" "Critical — must fix before production"
create_label "good first issue"    "7057ff" "Good for newcomers"

echo ""
echo "✅ Label setup complete!"
