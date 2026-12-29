---
title: "Verify a change without missions"
description: "gantry verify --contract decides whether a change may land from one verify.yaml: allowed paths, a size budget, rules over added lines and your check commands."
section: guides
order: 12
---

# Verify a change without missions

`gantry verify --contract` decides, without a model and without `.gitagent/`, whether a change may land. One file, `verify.yaml`, says what a change must satisfy. Verify judges the commits since a base by it: which paths changed, how much was added, whether an added line breaks a rule, and whether your check commands pass.

It ships in `@jeger-ai/opengantry` and the slim `@jeger-ai/opengantry-verify`.

## The contract

```yaml
schema: opengantry.verify.v1
base: origin/main                    # used only for a contract outside the repo; a committed one needs --base
scope:
  allowed_paths: [src/billing, tests/billing]   # absent: the whole repository
  allow_new: [src/shared/parts]      # folders, no patterns: only files the merge base does not have pass here, so no
                                     # edit, move or removal of one that was there, unless allowed_paths covers it.
                                     # Alone, nothing else may change. Versions before 5.1 refuse this key (exit 2)
  forbidden_paths: [src/billing/migrations]
size:
  max_added_lines: 400               # added lines outside size.exclude; deletions never count
  exclude: ["tests/**", "**/*.md"]
rules:                               # no added line in the matching files may match `forbid`, whatever ends the line
  - name: routes do not query the database
    files: ["src/billing/api/**/*.py"]
    forbid: "\\.query\\(|\\bselect\\("
    why: billing layers
checks:
  - name: unit tests
    run: npm test
    expect: exit0                    # exit0, or empty: prints nothing and exits 0 or 1
    failures: "^FAILED (\\S+)"       # names failing tests, for the baseline
  - name: no debug prints left
    run: git grep -n "console.log" -- src/billing
    expect: empty
  - name: end-to-end suite
    run: npm run e2e
    expect: exit0
    heavy: true                      # skipped by --quick
    quick_run: npm run e2e -- --smoke    # what --worktree runs instead
```

- **Paths.** A pattern without wildcards is the path or a folder above it (`.` is everything). `*` matches within one path segment, `**` across any depth, `?` one character.
- **Text.** Size and rules read every changed file as text, whatever `.gitattributes` says. Media files, fonts and archives count no lines; put other binary files in `size.exclude`.
- **Strict.** Unknown keys, wrong types, duplicate check names, invalid regular expressions and YAML aliases stop verify with exit `2` (`GXT_VERIFY_CONTRACT_INVALID`).
- **JSON gate contract.** A `.json` contract is a `gate.json` (`schema: opengantry.gate.v1`), the form a tool that generates contracts writes. It is read as it is and maps field for field (`cmd` to `run`, `self_check` to `quick_run`, `approach` to `why`). `cage_protect` and `part` are noted and ignored. The older schema name `commitly.gate.v1` is still read.

## Imports and layers

Regex rules see text. `imports` and `layers` see imports, in JS/TS and Python, and judge only the imports a change adds, so existing debt never blocks unrelated work.

```yaml
imports:                                   # these files may not import those modules
  - name: components do not use HttpClient
    files: ["client/src/**/*.component.ts"]
    forbid: ["@angular/common/http"]       # the module, or anything below it (/ for JS/TS, . for Python)
    why: web layers
layers:                                    # architecture boundaries
  - { name: api,        paths: [client/src/app/api] }
  - { name: components, paths: [client/src/app/components], may_not_import: [api] }
path_aliases:                              # TS/JS specifier prefix -> repository path
  "@app/": "client/src/app/"
python_paths: [src]                        # roots for absolute Python imports (default: the repository root)
```

- **JS/TS:** static imports, `export … from`, `require` and `import()` with a string. Relative paths resolve with the usual extensions (a `.js` specifier also finds the `.ts` file) and `index.*`; a specifier starting with a `path_aliases` key is rewritten first. Packages are never layer imports.
- **Python:** `import a.b`, `from a.b import c`, relative imports and multi-line imports in parentheses. `from app import api` resolves to `app/api.py` or `app/api/__init__.py` before `app/__init__.py`, so it counts as an import of the `api` layer.
- Files in another language are listed under `skipped`.
- Limits: an `import … from` inside a JS/TS string is also counted; a Python import on the same line as `if …:` is not read; `tsconfig.json` paths are not read, so list your aliases.

## Tests that judge the change

An agent can delete or skip a failing test or swallow its error. `tests` compares changed test files with your branch's start:

```yaml
tests:
  files: ["**/*.test.ts", "tests/**/test_*.py"]
  allow_reduction: ["src/legacy/**"]   # optional: test files this contract may thin out or delete
```

It fails when, over all of them:

- the number of assertions goes down (`expect(…)`, `expect.poll(…)`, `assert(…)`, `assert.equal(…)`; Python `assert`, `self.assert…(…)`, `pytest.raises(…)`), apart from files under `allow_reduction`;
- skip or focus markers are added, unless the test is new (`.skip`, `.only`, `.todo`, `.skipIf`, `.runIf`, `.if`, `.todoIf`, `.fails`, `.failing`, `.fixme`, `test.concurrent.skip`, `t.skip()`, `xit`, `xcontext`, `fdescribe`, `{ only: true }`, `{ skip: "reason" }`; `pytest.mark.skip`, `skipif` and `xfail` as a decorator or `pytestmark`, `@unittest.skip`, `pytest.skip(…)`, `importorskip`, `skipTest`, `raise SkipTest`, `__test__ = False`);
- trivially true assertions are added (`expect(true)`, `assert.ok(true)`; `assert True`);
- empty catch blocks are added (`catch {}`, `.catch(() => {})`; `except …: pass`).

**New tests may skip,** be always true or swallow errors while no earlier test is missing or renamed. Their assertions do not count; `new_skipped` counts skips. Focus markers fail, and computed titles outside new files. [Wrong stops](https://github.com/jeger-ai/opengantry/issues/553): 1.3 % of test changes, plus 2.4 % for assertions removed deliberately.

Moving a test passes. Comments are ignored. SARIF reports `verify/test-assertions`, `-markers`, `-tautologies` and `-empty-catches`. JS/TS and Python are read, others `skipped`. Custom helpers (`assertThat`, `should`), a skip reason in a variable, `this.skip()` and `from unittest import skip` are not seen. Test code in strings counts, but not in JS/TS templates without JSX or unclear quotes. Review stays needed.

## From another framework's plan

[`gantry adapt`](plan-adapters.md) makes contract and cage scope for one step.

## A task contract answers to the repository

A task's contract (a `gate.json`, a `verify.yaml` outside the repository) also gets the repository's law: when the base commit has a `verify.yaml`, its `imports`, `layers`, `path_aliases`, `python_paths`, `rules`, `forbidden_paths`, `tests`, `criticality` and `dependencies` are added to the task's (a task's `allow_reduction` is the task approver's decision and shows in the result). Nothing is removed; the task keeps its own checks, size budget and allowed paths. The result names the inherited file (`inherited`).

## Criticality

`criticality` adds a verdict for merge tools: `low` to `critical`, or `unknown` (treat as `critical`). It never fails the run.

```yaml
criticality:
  default_level: high                # files no class covers
  classes:
    - { name: auth, paths: [server/auth], never_auto: true }   # always critical
    - { name: docs, paths: [docs], level: low }
  classifier: { run: ./tools/classify-change, timeout_seconds: 60 }   # optional
```

Classes and `default_level` give the lowest level; `never_auto` is final. The classifier reads the diff on stdin, prints `{"level", "confidence", "rationale"}` and can only raise it; failure is `unknown`. `--criticality-record <dir>` keeps its inputs for training.

## `dependencies`

```yaml
# A POST-CHANGE CHECK, NOT PREVENTION: verify judges the npm lockfiles the change touched after the change was
# made; it can fail the run (mode: enforce), never stop install scripts that already ran. Every result says
# enforcement: audit. What it judges and what holds: guides/verify-dependencies.md (ADR-0062).
dependencies:
  schema: opengantry.dependency-policy.v1
  mode: audit                        # audit | enforce
  ecosystems:
    npm: { lockfile_versions: [3], npm_version: "11.6.2" }   # an exact npm 11.x
  registries: [https://registry.npmjs.org/]                   # compared exactly, never as a prefix
  # approved_baseline_digest: <sha256 of the graph imported as approved>   (optional)
  approval_refs: [.gitagent/dependency-approvals/]            # the default; approvals are read from the base
  # commit and signed with ssh-keygen -Y sign -n opengantry-dependency-approval by a key in
  # .gitagent/foreman/PLANNER.signing.pub
  lifecycle: { default: deny }       # deny (the default) | allow-approved
  limits: { max_nodes: 5000 }        # lower bounds only
```

## Who gets to change the contract

Commit `verify.yaml`. Verify reads a contract that the base commit has from there, so a pull request that loosens or untracks it is still judged by the old one: change the contract in its own pull request first. A committed contract cannot name its base: pass `--base` (else `GXT_VERIFY_BASE_REQUIRED`). A contract outside the repository, or one git never knew, is read from disk and may set `base:` (`contract.source` says which). A contract behind a link in the repository is refused. A contract read from disk escapes its scope and line budget.

## Run it

```bash
gantry verify --contract --base origin/main      # verify.yaml at the repository root, the committed change since base
gantry verify --contract path/to/gate.json --base main
```

Without the full CLI, the slim `@jeger-ai/opengantry-verify` package runs the same verify with the contract as its argument, and exports it as a library (`runVerifyContractEffect`, `verifyResultSarif`, …):

```bash
npx @jeger-ai/opengantry-verify@5 --base origin/main
npx @jeger-ai/opengantry-verify@5 path/to/gate.json --base main
```

| Option | What it does |
|--------|--------------|
| `--contract [file]` | The contract; default `verify.yaml` at the repository root |
| `--base <ref>` | The base commit. Required for a committed contract; a contract outside the repository may set `base:` instead |
| `--worktree` | Include uncommitted and untracked work: the check before you commit. Heavy checks run `quick_run`, or are skipped |
| `--quick` | Skip heavy checks |
| `--baseline` | At the base, on a clean tree: record which checks already fail, and how, in `verify-baseline.json` beside the contract |
| `--baseline-file <file>` | Another place for the baseline |
| `--out <file>` | Write the result |
| `--check-result <file>` | Pass only if that result passed in a full run for this HEAD, this base and this contract, on a clean tree |
| `--sign` | With `--out`: sign the result with your git signing key (SSH or GPG, as for commits) |
| `--sign keyless` | With `--out`: sign the result with Sigstore through the CI job's OIDC identity, no key needed (network) |
| `--allowed-signers <file>` | With `--check-result`: also require a good SSH signature by a key in this `ssh-keygen` allowed-signers file |
| `--certificate-identity <regexp>` | With `--check-result`: also require a keyless signature whose certificate identity matches; `--certificate-oidc-issuer <url>` sets the issuer (default GitHub Actions) |
| `--json` | Print the result on stdout (`--format sarif\|junit` wins over it) |
| `--format sarif\|junit` | Print the result as SARIF 2.1.0 or JUnit XML on stdout, for code scanning and test dashboards; the summary stays on stderr |

Without `--worktree`, verify judges the committed state and fails when the tree has uncommitted changes. Each check runs with `sh -c` at the repository root.

### A failing suite you inherited

When a check with `expect: exit0` already fails at the base, run `--baseline` there and commit `verify-baseline.json` with the contract. Later runs accept the failures the baseline names (matched by `failures`) and fail on any other, on a higher exit code than at the base, or when none matches. An error the pattern misses beside a known one can still pass, so cover every form it reports. A committed one is read from the base commit, so a branch cannot accept its own failures. After changing the contract, run `--baseline` again; until then verify stops (`GXT_VERIFY_BASELINE_STALE`).

## Exit codes

| Exit | Meaning |
|------|---------|
| `0` | Every path, the size, every rule and every check passed (`--check-result`: the result is verified) |
| `1` | At least one problem; each is listed on stderr as `verify: PROBLEM …` |
| `2` | Could not run: not a git work tree, no or an unknown base (a committed contract needs `--base`), an invalid or unreadable contract, a tracked contract that the base does not have, several merge bases (merge the base into your branch once more), an invalid baseline or one for another contract version |

## The result

`--json` and `--out` give `opengantry.verify-result.v1` ([`opengantry.verify-result.v2`](verify-dependencies.md#the-dependencies-section) with `dependencies`): status, mode, head and base, the contract's path, sha256 and source, the changed, outside and forbidden paths, the size against the budget, rule violations as `file:line`, each check's exit code, seconds, verdict and failure names, and `criticality`. It never holds file contents or command output; a failing check's output tail goes to stderr only. Write results outside the checkout, for example to `$RUNNER_TEMP`: verify refuses a tree with untracked files.

## Signed results

`--sign` adds a `signature` block to the result written by `--out`, made with the key git signs commits with (`gpg.format ssh` and `user.signingkey`, or GPG), in the same format as OpenGantry receipts. With `--allowed-signers` (one `principal key` line per signer, the format of `ssh-keygen -Y verify`), `--check-result` says VERIFIED only for a result signed by a listed key and unchanged since; it names the signer.

```bash
gantry verify --contract --base origin/main --out ../verify.json --sign
gantry verify --contract --base origin/main --check-result ../verify.json --allowed-signers .github/allowed_signers
```

### Keyless signatures

In CI there is usually no signing key. `--sign keyless` signs with Sigstore instead: the job's OIDC identity gets a short-lived certificate, and the signature is recorded in the public Rekor transparency log. It needs `permissions: id-token: write` in GitHub Actions, or an OIDC token in `SIGSTORE_ID_TOKEN`; without one, verify stops with `GXT_VERIFY_SIGN_NO_IDENTITY` (exit 2). It is the only part of verify that uses the network.

```yaml
permissions: { contents: read, id-token: write }
# ...
- run: npx -y @jeger-ai/opengantry-verify@5 --base ${{ github.event.pull_request.base.sha }} --out "$RUNNER_TEMP/verify.json" --sign keyless
```

Check it anywhere with the workflow that must have signed it:

```bash
gantry verify --contract --base origin/main --check-result ../verify.json \
  --certificate-identity '^https://github\.com/acme/app/\.github/workflows/verify\.yml@'
```

The log entry shows the repository and workflow that signed, never the change: the log gets a digest of the result. The result file itself names changed paths and checks.

## In CI

```yaml
- uses: actions/checkout@v4
  with: { fetch-depth: 0 }           # the base commit must be present
- uses: actions/setup-node@v4
  with: { node-version: 24 }
- run: npx -y @jeger-ai/opengantry-verify@5 --base ${{ github.event.pull_request.base.sha }}
```

For code-scanning alerts on the pull request, upload SARIF:

```yaml
- run: npx -y @jeger-ai/opengantry-verify@5 --base ${{ github.event.pull_request.base.sha }} --format sarif > "$RUNNER_TEMP/verify.sarif"
- uses: github/codeql-action/upload-sarif@v3
  if: always()
  with: { sarif_file: "${{ runner.temp }}/verify.sarif" }
```

SARIF has one result per changed path outside `allowed_paths` (`verify/outside-allowed-paths`) or under `forbidden_paths` (`verify/forbidden-path`), per added line a rule, import rule or layer forbids (`verify/rule`, `verify/import`, `verify/layer`, at that line), and one on the contract for the size budget (`verify/size`), each failing check (`verify/check`) and an uncommitted tree (`verify/uncommitted`). JUnit has a case for scope and size, and one per rule, import rule, layer and check. Neither holds file contents or command output.

Make the job a required check to block merges. Run [`gantry cage check`](../cage/check.md) in the same pipeline: verify judges only what the contract says, and the cage covers CI configs, `.env` files and git hooks.

## Limits

- Checks run whatever the contract says, with the job's permissions, so it comes from the base commit or from outside the repository.
- An unsigned result is bound by sha256 only: `--check-result` catches stale results, not forged ones. When it travels between machines, use `--sign` and `--allowed-signers` (or `--sign keyless` and `--certificate-identity`).
- Checking a keyless signature fetches the Sigstore trust root; without network access it fails.
- Import, layer and test-integrity checks read JS/TS and Python; other languages need regex `rules`.

When someone must approve the area, and a reviewer check the evidence, use [missions](../start/how-it-works.md).

Design notes: [ADR-0051 standalone verify contract](https://github.com/jeger-ai/opengantry/blob/main/.gitagent/out-of-scope/ADR-0051-standalone-verify-contract.md), [ADR-0055 keyless verify signatures](https://github.com/jeger-ai/opengantry/blob/main/.gitagent/out-of-scope/ADR-0055-keyless-verify-signatures.md).
