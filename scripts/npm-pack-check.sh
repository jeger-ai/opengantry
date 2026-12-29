#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# PACK_CHECK_SKIP_BUILD=1 packs dist/ as it is, to check what a publish from this working copy would ship.
if [[ "${PACK_CHECK_SKIP_BUILD:-}" != "1" ]]; then
  npm run build
fi
TARBALL=$(npm pack --silent)
trap 'rm -f "$TARBALL"' EXIT

listing=$(tar -tzf "$TARBALL")

for path in \
  package/dist/cli/index.js \
  package/templates/integrations/compatibility.json \
  package/LICENSE \
  package/README.md; do
  # Avoid printf|grep SIGPIPE under pipefail (false "missing" when grep exits early on match).
  if ! grep -qxF -- "$path" <<<"$listing"; then
    echo "npm-pack-check: missing $path in $TARBALL" >&2
    exit 1
  fi
done

if grep -qE 'package/dist/(cli|packages/[^/]+)/tests/' <<<"$listing"; then
  echo "npm-pack-check: unexpected test files in tarball" >&2
  exit 1
fi

if grep -qE '\.tsbuildinfo$' <<<"$listing"; then
  echo "npm-pack-check: unexpected .tsbuildinfo files in tarball" >&2
  exit 1
fi

# gxt-attest-ingest.yml loads yaml from the installed package (F18), so it stays a runtime dependency.
tar -xOzf "$TARBALL" package/package.json | node scripts/lib/runtime-deps.mjs yaml

# Test layers live in packages/*/src/testing/ and never ship (ADR-0064, MSN-0415 A1.10).
if grep -qE '/testing/' <<<"$listing"; then
  echo "npm-pack-check: unexpected testing/ files in tarball" >&2
  grep -E '/testing/' <<<"$listing" >&2
  exit 1
fi

# Every compiled module must still have its source (MSN-0273): tsc never deletes outputs, so a renamed or deleted
# src/<path>.ts leaves dist/<path>.js behind, and npm publishes all of dist/.
orphans=()
while IFS= read -r entry; do
  rel="${entry#package/dist/}"
  for suffix in .d.ts.map .js.map .d.ts .js; do
    if [[ "$rel" == *"$suffix" ]]; then
      stem="${rel%"$suffix"}"
      # dist/packages/<name>/src/x.js comes from packages/<name>/src/x.ts (ADR-0052 step 2); the rest from src/.
      if [[ "$stem" == packages/* ]]; then source="${stem}.ts"; else source="src/${stem}.ts"; fi
      [[ -f "$source" ]] || orphans+=("${entry#package/}")
      break
    fi
  done
done < <(grep -E '^package/dist/.+\.(js|d\.ts)(\.map)?$' <<<"$listing" || true)
if [[ ${#orphans[@]} -gt 0 ]]; then
  echo "npm-pack-check: ${#orphans[@]} file(s) in the tarball have no source in src/ or packages/ (run npm run build, which prunes them):" >&2
  printf '  %s\n' "${orphans[@]}" >&2
  exit 1
fi

# The verify package as a consumer gets it: no effect to install, and its types hold without one (MSN-0538).
# A pattern that matches nothing passes, so the count is checked too.
consumer=$(node --test --test-reporter=tap --test-name-pattern "^types: a consumer|^package.json:" packages/opengantry-verify/tests/verify-package.test.mjs) || { printf '%s\n' "$consumer" >&2; exit 1; }
if ! grep -qx '# pass 2' <<<"$consumer"; then
  echo "npm-pack-check: expected the two consumer tests of verify-package.test.mjs to run; were they renamed?" >&2
  exit 1
fi

# The owner-signed size budgets (ADR-0064, Signed budgets; MSN-0413).
node scripts/size-budget-check.mjs

echo "pack:check OK ($TARBALL)"
