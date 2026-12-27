#!/usr/bin/env bash
# OpenGantry dogfood: run the full local GXT + gantry stack before push/PR.
# Usage: ./scripts/dev-validate.sh [base-ref] [head-ref]
#   base-ref defaults to origin/main (falls back to HEAD~1)
#   head-ref defaults to HEAD
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || {
  echo "dev-validate: not inside a git repository" >&2
  exit 1
}
cd "$ROOT"

BASE_REF="${1:-origin/main}"
HEAD_REF="${2:-HEAD}"

./scripts/dev-validate-core.sh "${BASE_REF}" "${HEAD_REF}"

echo "dev-validate: net production lines since v4.1.0 (#400 G2, limit signed in ADR-0064)"
node scripts/arch-net-sum.mjs v4.1.0 --signed

# A mission whose gate is `npm run validate` starts this script again from the step below; that run leaves the step out
# (#426). The marker names the commit under check, so one left over in a shell does not switch the step off elsewhere.
MISSIONS="no mission-verify"
if [[ "${OG_DEV_VALIDATE_RUNNING:-}" == "$(git rev-parse HEAD)" ]]; then
  echo "dev-validate: started by the PR mission verify of another dev-validate; not verifying the missions again"
elif git rev-parse --verify "${BASE_REF}^{commit}" >/dev/null 2>&1; then
  OG_DEV_VALIDATE_RUNNING="$(git rev-parse HEAD)"
  export OG_DEV_VALIDATE_RUNNING
  echo "dev-validate: PR mission verify (${BASE_REF}...${HEAD_REF})"
  node dist/cli/index.js ci verify-missions --base "${BASE_REF}" --head "${HEAD_REF}"
  MISSIONS="mission-verify"
fi

echo "dev-validate OK — stack: check, manifest, tests, doctor, changed-code, MSN, net lines, ${MISSIONS}"
