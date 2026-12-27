#!/usr/bin/env bash
# =============================================================================
# Repository hygiene guard (#1819)
# =============================================================================
# Fails when generated output, local junk or unexpectedly large files are
# tracked in git. Run it before pushing:
#
#   ./scripts/check-repo-hygiene.sh
#
# CI runs the same script (.github/workflows/repo-hygiene.yml).
#
# Optional environment variables:
#   MAX_FILE_KB - largest tracked file allowed, in KiB (default: 1024)
# =============================================================================

set -euo pipefail

MAX_FILE_KB="${MAX_FILE_KB:-1024}"
status=0

# 1. Tracked files that .gitignore says should not be committed.
ignored="$(git ls-files --cached --ignored --exclude-standard)"
if [ -n "$ignored" ]; then
    echo "::error::These tracked files match .gitignore. Untrack them with 'git rm --cached <path>':"
    echo "$ignored"
    status=1
fi

# 2. Generated artifacts, even if a .gitignore rule was weakened.
generated="$(git ls-files | grep -E \
    '(^|/)(test_snapshots|target|node_modules|dist|coverage|mutants\.out)/|\.(wasm|profraw|log|db|sqlite|sqlite3)$' \
    || true)"
if [ -n "$generated" ]; then
    echo "::error::These tracked files look like generated output:"
    echo "$generated"
    status=1
fi

# 3. Large files, which are usually build output, dumps or binaries. One `wc`
# per batch of files rather than per file; its "total" lines are skipped.
max_bytes=$((MAX_FILE_KB * 1024))
large="$(git ls-files -z \
    | xargs -0 -r wc -c 2>/dev/null \
    | awk -v max="$max_bytes" '{
        size = $1
        sub(/^ *[0-9]+ /, "")
        if ($0 != "total" && size > max) printf "%s (%d KiB)\n", $0, size / 1024
      }' \
    || true)"
if [ -n "$large" ]; then
    echo "::error::These tracked files are larger than ${MAX_FILE_KB} KiB:"
    echo "$large"
    status=1
fi

if [ "$status" -eq 0 ]; then
    echo "Repository hygiene check passed."
fi
exit "$status"
