#!/usr/bin/env bash
# MSN-0416 (#400 S1.5, spec v5.3 G10): run a downstream consumer's build and tests against this checkout's packages.
#
#   bash scripts/downstream-check.sh <consumer-dir> <consumer-ref> [--build "<cmd>"] [--test <file|glob>]... [--isolated "<cmd>"]...
#
# Works in temp copies only; the consumer repository and this checkout are not changed. Run `npm run build` first.
#  1. clones <consumer-dir> at <consumer-ref> (a commit, branch or remote ref of that repository);
#  2. for each of @jeger-ai/opengantry, -verify and -cage that the consumer pins, packs this checkout's package with its
#     version set to the pinned one (`npm version --no-git-tag-version`, and the built CLI_VERSION constant), since
#     consumers check the exact version; after the install, every bin of those packages must print that version;
#  3. runs `npm ci` in the consumer, then `npm install --no-save` of those tarballs;
#  4. runs the build (default `npm run build`), then `node --test` over the --test files, then each --isolated command
#     with only node and git on PATH, from an empty directory outside the consumer, with CONSUMER_DIR set to the built
#     consumer: a command that copies a vendored bundle elsewhere and runs it there shows it needs no node_modules (B1).
# Exit 0 when everything passed; non-zero at the first failure. Needs network access for `npm ci`.
set -euo pipefail

usage() {
  sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//' >&2
  exit 2
}
[[ $# -ge 2 ]] || usage
CONSUMER="$(cd "$1" && pwd)"
REF="$2"
shift 2
BUILD="npm run build"
TESTS=()
ISOLATED=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --build) [[ $# -ge 2 ]] || usage; BUILD="$2"; shift 2 ;;
    --test) [[ $# -ge 2 ]] || usage; TESTS+=("$2"); shift 2 ;;
    --isolated) [[ $# -ge 2 ]] || usage; ISOLATED+=("$2"); shift 2 ;;
    *) usage ;;
  esac
done

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
[[ -f "$ROOT/dist/cli/index.js" ]] || { echo "downstream-check: no dist/cli/index.js (run npm run build)" >&2; exit 2; }
TMP="$(mktemp -d "${TMPDIR:-/tmp}/gantry-downstream.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/tarballs" "$TMP/stage" "$TMP/isolated-bin"

SHA="$(git -C "$CONSUMER" rev-parse --verify --quiet "$REF^{commit}")" || { echo "downstream-check: $REF is not a commit in $CONSUMER" >&2; exit 2; }
git clone -q --shared --no-checkout "$CONSUMER" "$TMP/consumer"
git -C "$TMP/consumer" -c advice.detachedHead=false checkout -q --detach "$SHA"
echo "downstream-check: consumer at ${SHA:0:12} ($REF)"

# name, then this checkout's folder for it.
PACKAGES=("@jeger-ai/opengantry ." "@jeger-ai/opengantry-verify packages/opengantry-verify" "@jeger-ai/opengantry-cage packages/opengantry-cage")
pinned() {
  node -e 'const p=require(process.argv[1]); const v={...p.devDependencies,...p.dependencies}[process.argv[2]]; if (v) console.log(v)' "$TMP/consumer/package.json" "$1"
}

packed=0
PINNED=()
for entry in "${PACKAGES[@]}"; do
  read -r name dir <<<"$entry"
  version="$(pinned "$name")"
  [[ -n "$version" ]] || continue
  if ! [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$ ]]; then
    echo "downstream-check: the consumer pins $name as '$version'; an exact version is needed to stand in for it" >&2
    exit 1
  fi
  stage="$TMP/stage/${name##*/}"
  mkdir -p "$stage"
  # Exactly the files npm would publish from this checkout, then the consumer's version on the copy.
  (cd "$ROOT/$dir" && npm pack --dry-run --json --ignore-scripts 2>/dev/null) |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for (const f of JSON.parse(s)[0].files) console.log(f.path)})' |
    while IFS= read -r f; do mkdir -p "$stage/$(dirname "$f")" && cp "$ROOT/$dir/$f" "$stage/$f"; done
  # The built bins report CLI_VERSION, minified in the bundles: this checkout's version as a string literal becomes the pin.
  own="$(node -p 'require(process.argv[1]).version' "$ROOT/$dir/package.json")"
  { grep -rlF "\"$own\"" "$stage/dist" --include='*.js' || true; } | while IFS= read -r f; do
    sed -i "s/\"${own//./\\.}\"/\"$version\"/g" "$f"
  done
  (cd "$stage" && npm version --no-git-tag-version --allow-same-version "$version" >/dev/null && npm pack --silent --ignore-scripts --pack-destination "$TMP/tarballs" >/dev/null)
  PINNED+=("$name $version")
  echo "downstream-check: packed $name from ${dir} as $version"
  packed=$((packed + 1))
done
[[ $packed -gt 0 ]] || { echo "downstream-check: the consumer pins none of the @jeger-ai/opengantry packages" >&2; exit 1; }

cd "$TMP/consumer"
echo "downstream-check: npm ci, then the packed tarballs"
npm ci --no-audit --no-fund >/dev/null
npm install --no-save --no-audit --no-fund "$TMP"/tarballs/*.tgz >/dev/null
# Every bin of a stood-in package reports the pinned version, as package.json does.
for entry in "${PINNED[@]}"; do
  read -r name version <<<"$entry"
  node -e '
    const path = require("node:path"); const { execFileSync } = require("node:child_process");
    const [dir, want] = process.argv.slice(1); const pkg = require(path.join(dir, "package.json"));
    const bins = typeof pkg.bin === "string" ? { [pkg.name]: pkg.bin } : pkg.bin ?? {};
    for (const [bin, rel] of Object.entries(bins)) {
      const got = execFileSync(process.execPath, [path.join(dir, rel), "--version"], { encoding: "utf8" }).split(String.fromCharCode(10))[0];
      if (got !== want) { console.error(`downstream-check: ${bin} reports ${got}, not the pinned ${want}`); process.exit(1); }
    }' "$TMP/consumer/node_modules/$name" "$version"
done
echo "downstream-check: build: $BUILD"
bash -c "$BUILD"
if [[ ${#TESTS[@]} -gt 0 ]]; then
  echo "downstream-check: node --test ${TESTS[*]}"
  node --test "${TESTS[@]}"
fi
ln -s "$(command -v node)" "$TMP/isolated-bin/node"
ln -s "$(command -v git)" "$TMP/isolated-bin/git"
mkdir -p "$TMP/isolated-cwd"
for cmd in "${ISOLATED[@]}"; do
  echo "downstream-check: with only node and git on PATH, outside the consumer: $cmd"
  (cd "$TMP/isolated-cwd" && env -i HOME="$TMP/home" PATH="$TMP/isolated-bin" CONSUMER_DIR="$TMP/consumer" "$(command -v bash)" -c "$cmd")
done
echo "downstream-check: OK ($packed package(s) at the consumer's pinned versions)"
