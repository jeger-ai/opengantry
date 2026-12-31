#!/usr/bin/env bash
# Inventory for the Effect migration (issue #400, ADR-0064): counts of the patterns each phase moves or removes.
# Production = packages/*/src and src/cli without tests. A report: exits 0, or 1 outside this repository.
# Usage: bash scripts/effect-inventory.sh
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || ROOT=""
if [[ -z "$ROOT" || ! -d "$ROOT/packages/core/src" || ! -d "$ROOT/src/cli" ]]; then
  echo "effect-inventory: run inside the OpenGantry repository (no packages/core/src and src/cli found)" >&2
  exit 1
fi
cd "$ROOT"

files() { grep -rl --include=*.ts -E "$1" packages/*/src src/cli | grep -v /tests/ || true; }
hits()  { grep -rn --include=*.ts -E "$1" packages/*/src src/cli | grep -v /tests/ | grep -v '^\S*:[0-9]*:import' || true; }
row()   { printf '%-30s calls=%-4s files=%s\n' "$1" "$(hits "$2" | wc -l)" "$(files "$2" | wc -l)"; }
# Files that import a specifier matching $2, by from, side-effect import, import() or require().
importers() { printf '%-30s files=%s\n' "$1" "$(files "\\b(from|import|require)\\s*\\(?\\s*[\"']$2[\"']" | wc -l)"; }

row "sync spawn calls"    '\b(spawnSync|execSync|execFileSync)\('
row "async spawn calls"   '\b(spawn|execFile|fork)\('
row "sync fs read/write"  '\b(readFileSync|writeFileSync)\('
row "git helper calls"    '\bgit(Run|RunBytes|Output|BlobAt)\('
row "Error subclasses"    'class \w+ extends \w*Error\b'
# The sandbox canaries are scripts for a plain node inside the sandbox, where effect does not exist (MSN-0484).
printf '%-30s calls=%-4s files=%s\n' "Date.now/setTimeout" "$(hits '\b(Date\.now|setTimeout)\(' | grep -v '/sandbox-probe/canaries\.ts:' | wc -l)" "$(files '\b(Date\.now|setTimeout)\(' | grep -v '/sandbox-probe/canaries\.ts$' | wc -l)"
importers "zod importers"                  "zod(/mini)?"
importers "commander importers"            "commander"
importers "effect importers"               "effect(/[^\"']*)?"
importers "platform-node-shared importers" "@effect/platform-node-shared(/[^\"']*)?"
# S1.3: bridge calls into ported code (0: S6.3 deleted the bridges), and the L1 disables that give a refusal-ok reason (reviewers read each).
row "bridges"             '\brunBridge(Sync|Promise)\('
row "refusal-ok disables" 'refusal-ok:'
# S1.4: the *Test layer files (G11), and spawn calls outside the git platform files. The one left is final: the script text
# in admission/dispatch.ts (MSN-0551). The sandbox probe is left out of the row, it only names spawn calls in its scripts.
printf '%-30s files=%s\n' "testing layer files" "$(find packages/*/src/testing -name '*.ts' 2>/dev/null | wc -l)"
PLATFORM_FILES='^packages/(git/src/(platform|proc-service|git-service|fs-service)|cage/src/sandbox-probe/(fixture|host|probe))\.ts:'
printf '%-30s calls=%-4s files=%s\n' "spawn outside platform files" \
  "$(hits '\b(spawnSync|execSync|execFileSync|spawn|execFile|fork)\(' | grep -Ev "$PLATFORM_FILES" | grep -v 'Effect\.fork(' | wc -l)" \
  "$(hits '\b(spawnSync|execSync|execFileSync|spawn|execFile|fork)\(' | grep -Ev "$PLATFORM_FILES" | grep -v 'Effect\.fork(' | cut -d: -f1 | sort -u | wc -l)"
echo "zod importers by package:"
files 'from "zod(/mini)?"' | cut -d/ -f1-2 | sort | uniq -c
