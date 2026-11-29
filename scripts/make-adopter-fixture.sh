#!/usr/bin/env bash
# MSN-0416 (#400 S1.5, spec v5.3 G12): the adopter fixture the 5.0 upgrade test starts from. It installs the published
# @jeger-ai/opengantry at VERSION from the npm registry into a temp directory (--ignore-scripts, dependency ranges as
# of BEFORE), runs its `gantry init --yes` in a new git repository, and copies the resulting tree (without .git) to OUT.
#
#   bash scripts/make-adopter-fixture.sh [VERSION] [OUT]     defaults: 4.1.0 test/fixtures/adopter-<VERSION>
#
# The tree is committed; re-running with the same VERSION and BEFORE gives the same files. Needs network access.
set -euo pipefail

VERSION="${1:-4.1.0}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${2:-$ROOT/test/fixtures/adopter-$VERSION}"
# Absolute before any cd, so a relative OUT lands where the caller meant.
[[ "$OUT" = /* ]] || OUT="$PWD/$OUT"
# The registry as it stood when 4.1.0 was current (as scripts/cold-start-check.mjs pins its reference).
BEFORE="${ADOPTER_FIXTURE_BEFORE:-2026-11-26}"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/gantry-adopter-fixture.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

# A clean environment: no repository location, no gantry session, no user git config.
clean_env=(env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_COMMON_DIR -u GANTRY_MISSION -u GANTRY_HOOK_LOCAL_BUILD
  HOME="$TMP/home" XDG_CONFIG_HOME="$TMP/home/.config" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
  GIT_AUTHOR_NAME=Fixture GIT_AUTHOR_EMAIL=adopter@fixture.test GIT_COMMITTER_NAME=Fixture GIT_COMMITTER_EMAIL=adopter@fixture.test
  GIT_AUTHOR_DATE=2026-01-01T00:00:00Z GIT_COMMITTER_DATE=2026-01-01T00:00:00Z)
mkdir -p "$TMP/home/.config" "$TMP/prefix" "$TMP/repo"

echo "make-adopter-fixture: installing @jeger-ai/opengantry@$VERSION (registry as of $BEFORE)"
"${clean_env[@]}" npm install --prefix "$TMP/prefix" --ignore-scripts --no-audit --no-fund --no-save --before="$BEFORE" \
  "@jeger-ai/opengantry@$VERSION" >/dev/null
GANTRY="$TMP/prefix/node_modules/.bin/gantry"
got="$("${clean_env[@]}" "$GANTRY" --version | head -1)"
if [[ "$got" != "$VERSION" ]]; then
  echo "make-adopter-fixture: installed gantry reports $got, not $VERSION" >&2
  exit 1
fi

cd "$TMP/repo"
"${clean_env[@]}" git init -q -b main
printf '# adopter fixture\n' > README.md
"${clean_env[@]}" git add README.md
"${clean_env[@]}" git -c commit.gpgsign=false commit -q -m "initial"
echo "make-adopter-fixture: gantry init --yes ($VERSION)"
"${clean_env[@]}" "$GANTRY" init --yes >/dev/null

rm -rf "$OUT"
mkdir -p "$OUT"
# Everything init left in the working tree, tracked or not, without .git.
tar -C "$TMP/repo" --exclude=./.git -cf - . | tar -C "$OUT" -xf -
echo "make-adopter-fixture: wrote $(find "$OUT" -type f | wc -l | tr -d ' ') files to ${OUT#"$ROOT"/}"
