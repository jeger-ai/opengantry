---
title: "Release notes"
description: "What changed in each release of @jeger-ai/opengantry and its slim cage and verify packages. Upgrade steps and behaviour changes are in CHANGELOG.md."
section: reference
order: 6
---

# Release notes

Install the latest release with `npm install -g @jeger-ai/opengantry`, or pin a version listed here. Upgrade steps and behaviour changes for each version are in [`CHANGELOG.md`](https://github.com/jeger-ai/opengantry/blob/main/docs/CHANGELOG.md).

## 5.0.1

The first release of version 5. There is no 5.0.0: that number was published and withdrawn in November 2026, and npm never gives a number out again.

Install with `npm install -g @jeger-ai/opengantry`. A repository on 4.x is upgraded first: [Upgrade from 4.x to 5](../guides/upgrade-5.md).

Missions, contracts, run records and signatures from 4.x stay valid.

- **Fixes a data loss of 4.x:** with a scope (`--allow-only`, `allow_only:`) the session cage and `cage watch` could delete your ignored files, such as a local database or `*.key`, after an agent edited `.gitignore`. All 4.x versions have this. Without a scope, a protected file the cage could not read at the start was deleted when it became readable, and after a killed session the next run overwrote later edits. 5.0.1 removes a file only when it knows the file is new, and keeps a copy of every file recovery replaces.
- **An agent cannot switch your tests off unseen:** the cage protects test-runner config such as `pytest.ini`, `conftest.py`, `vitest.config.*` and `jest.config.*`. `verify.yaml` sees lines hidden behind `.gitattributes`, more forms of skipped tests and more import forms.
- **A pull request cannot change what judges it:** the approval seals what the Planner decided (scope, skill, gate, answers) and counts for one pull request, and the rules and the Planner's keys come from the base branch.
- **The first mission works as documented:** `gantry legislate` prints the answers it needs, new missions are proven by a run record instead of copied log quotes, and `gantry init --tutorial` runs to the end. The guide's commands are tested with every release.
- **Stopping gantry stops what it started:** Ctrl-C, SIGTERM and a closed terminal end the gate, the agent or the npm run, and temporary folders are removed.
- **Safer upgrades:** `npx @jeger-ai/opengantry@5` works, an interrupted `gantry upgrade apply` can be run again, and it writes the managed files only as the Planner approved them. The plan names your own files that differ from the new version.
- **Fewer dependencies:** the cage package has none at run time, the verify package two. `zod`, `commander` and `@clack/prompts` are no longer direct dependencies; the MCP SDK still brings `zod`.
- **For factories:** `verifyFactoryCandidateEffect` reads structured test evidence and reports `gate_no_tests`, `test_count_drop` and `test_count_unknown`. A release branch into the default branch is judged merge by merge.

Breaking changes:

- **Command line:** `gantry cage` and `gantry-cage` need `--` before the command (`gantry cage -- npm test`). Every usage error exits 2. A few unused flags of `verify`, `runtime exec` and `init` are gone. `gantry cage check` fails on changes to test-runner config (`pyproject.toml`, `vitest.config.*`); a workflow whose `npx` names no version gets this at release.
- **Missions:** each pull request needs its own Planner commit, and a change in a forbidden zone needs a mission. A typo or an unknown key in `.gitagent/config.yaml` stops the checks.
- **Libraries:** OpenGantry now runs on [Effect](https://effect.website). The functions of `@jeger-ai/opengantry-verify` that read files, run git or sign return Effects, as do those of `@jeger-ai/opengantry/kernel`, and have new names that end in `Effect` (`runVerifyContractEffect`, `verifyMissionEffect`): code written for 4.x stops at the import. `isRefusal(e)` replaces `e instanceof GantryUserError`, and `decodeVerifyInputEffect` replaces `verifyInput.parse`.
- **Support:** security fixes ship for 5.x only, and so does the fix of the data loss.

## 5.0.0-next.3 (prerelease)

Install with `npm install -g @jeger-ai/opengantry@next`; the `latest` tag stays on 4.1.1. Coming from 4.x, read [Upgrade from 4.x to 5](../guides/upgrade-5.md). 5.0.0-next.2 was tagged but never published.

- **Breaking, command line:** `gantry cage` and `gantry-cage` need `--` before the command (`gantry cage -- npm test`). Every usage error exits 2. Unused flags of `verify`, `runtime exec` and `init` are gone, and `--help` has a new layout.
- **Breaking, libraries:** `verifyMission` and `loadGovernanceBundle` from `@jeger-ai/opengantry/kernel` return Effects, and `isRefusal(e)` replaces `e instanceof GantryUserError` in `@jeger-ai/opengantry-verify`.
- **Signals:** SIGINT and SIGTERM stop what `gantry verify`, `runtime exec`, `npm ci`, `mcp serve` and `admission probe` started, and temporary folders are removed.
- **Cage:** the built-in `runner_config` rule protects test-runner config such as `pytest.ini`, `conftest.py` and `jest.config.*`. The cage stops when it cannot read the manifest's directory.
- **Upgrades:** the package has the command `opengantry`, so `npx` finds it. An interrupted `gantry upgrade apply` can be run again. A repository that has the attest workflow gets its new version.
- **Mission check:** a release branch into the default branch is judged merge by merge.
- **Fewer dependencies:** `commander` and `@clack/prompts` are gone, and `@jeger-ai/opengantry-cage` has no runtime dependencies.
- **Examples:** four parked examples that no longer built are removed; they stay readable at the tag `v4.1.1`.

## 5.0.0-next.1 (prerelease)

Install with `npm install -g @jeger-ai/opengantry@next`; the `latest` tag stays on 4.1.1.

- **Effect Schema replaces zod:** missions, org policy, admission records, dependency files, the factory verifier's input and the MCP tools validate with Effect Schema, with the same verdicts and issue paths as zod (checked against verdicts frozen before each change). Error messages use Effect's wording; codes and exit codes are unchanged.
- **Breaking for library users:** `verifyInput` from `@jeger-ai/opengantry-verify` is an Effect Schema; decode with `Schema.decodeUnknownSync(verifyInput)`. The package depends on `effect` for its types and no longer on `zod`.
- **Factory verifier:** structured test evidence (`report`, `testGates`, `baseEvidence`, `testCount` amendments) with the findings `gate_no_tests`, `test_count_drop` and `test_count_unknown`; a changed runner config file (`pytest.ini`, `conftest.py`, `jest.config.*` and others) reports `runner_config`.
- **Admission broker:** its socket, launch and dispatch run under a scope that cleans up on every exit; a dispatch's background processes end with it.
- **MCP:** the server runs the SDK's low-level `Server`; `tools/list` is unchanged.
- **Upgrades:** `gantry upgrade` orders prerelease versions, and prereleases publish under the npm dist-tag `next`.

Design notes: ADR-0064, ADR-0065.

## 4.1.1

- **Security:** `cross-spawn` 7.1.2 in the repository's lockfile (Windows command and argument injection; a fresh install already resolved a fixed version), with `tuf-js` 6.0.3 and `minimatch` 11.0.12 under sigstore.
- **Sync merges:** `gantry ci verify-missions` judges a merge of the default branch into another branch on its own commits, verifies only the missions that merge changes, and reports the files resolved by hand. The pre-push hook verifies only the missions that unpushed commits change.
- **Fixes:** `gantry verify --contract` no longer judges an untracked contract against its own paths; the Cursor shell guard asks instead of allowing input it cannot read; `scripts/gxt-shell-agent.sh` passes agent arguments as its usage says.
- **Groundwork for 5.0:** `effect` 4.2.1 and `@effect/platform-node-shared` as pinned dependencies that the CLI does not call yet, the Effect import rules, signed size and cold-start budgets, and conformance pins for the outputs 5.0 must keep. Commands, flags and outputs are unchanged.
- **Example:** `examples/fastapi-pytest`, a FastAPI service whose contract protects its pytest suite.

## 4.1.0

- Linux launchers can isolate host-side cage Git operations from agent-writable Git configuration in ordinary and linked worktrees. The sandboxed agent retains its staging area and approved hooks. See [Host Git isolation](../cage/host-git.md).

- **Breaking: Node.js `^24.15.0 || >=26`** (was `>=24`) for all three packages.
  - **Dependencies:** sigstore 5, which needs that floor; it brings glob 14 and clears GHSA-qxr8-q827-836c and GHSA-3g3m-2fjr-6pw4.
- **Breaking (#356):** draft-token key: `~/.opengantry`; break-glass anchor committed, notes Planner-signed; hooks, launchers: installed `gantry`; Linux broker `gantry admission serve` (push/PR)/`probe`/`launch` (closes fds), `gxt_admission_request`; [`cage policy --strict-network`](../cage/policy.md#strict-network). Unproven sandboxing: same-user processes reach them.
- **[Dependency admission](../guides/verify-dependencies.md)** in `gantry verify --contract` and [`gantry npm ci`](../guides/npm-ci.md).

- On Linux, the admission probe checks all four protected GitHub credential variables with a separate environment control. [Linux acceptance results](https://github.com/jeger-ai/opengantry/issues/382)

- Factory controllers can import `verifyFactoryCandidate`, `verifyInput`, and the TypeScript type `VerifyInput` from `@jeger-ai/opengantry-verify`. The verifier checks gate evidence for the exact candidate and compares approved assertion edits byte-for-byte, including edits to or from an empty string. [Acceptance contract](https://github.com/jeger-ai/opengantry/blob/v4.1.0/docs/reference/factory-acceptance.md)

## 4.0

- **4.0.3** Every `gantry verify --contract` result carries a criticality verdict: a `criticality` section in `verify.yaml` sorts the changed paths into classes, marks some `never_auto`, and can ask a classifier command; the verdict is signed with the result and never fails a run, and `--criticality-record <dir>` keeps the verdict, with the classifier's input when a classifier ran, for contracts that have the section. The JSON gate contract's schema is now `opengantry.gate.v1`; `commitly.gate.v1` is still read, but the result's `contract.format` is now `gate` for both names (was `commitly_gate`), so a tool that matches the old value must accept the new one. Both work in `@jeger-ai/opengantry-verify` too.
- **4.0.2** `gantry cage policy --agent claude-code` prints Claude Code sandbox and permission settings built from the cage's rules and the read guard's secret list, for you to review and merge into `.claude/settings.json`; `--contract` adds a verify contract's forbidden paths. Full package only. Details: [Agent sandbox settings](../cage/policy.md).
- **4.0.1** The CI workflow `gantry init --ci` and `gantry upgrade` install works in your repository: it installs `@jeger-ai/opengantry` from npm and runs only `gantry` commands, with the job names `pr_governance`, `manifest`, `msn_commits` and `mission_verify`. 4.0.0 shipped a copy of this repository's own CI, which built the CLI from source and failed elsewhere. If `gantry upgrade` already installed it, `gantry upgrade plan --stage` and `gantry upgrade apply` replace it. The `gxt-attest-ingest.yml` template is fixed the same way.
- **4.0.0** The major the rewrite record announced: the same commands, flags, exit codes and `GXT_*` error codes; the deprecated names gone; law files in YAML.
  - **Fewer commands.** `report`, `metrics`, `audit-rigor`, `context-feed`, `scan` (with the KPI gate), `blueprint`, `init --discover`, `domains`, `register`, `check-imports`, `triage`, `start`, `status` and `check` are gone; `pin`/`unpin`, `hooks` and `release check` moved under `mission`, `hook` and `deps check --since`; MCP keeps 12 tools, and `gantry upgrade plan --stage` stages a substrate upgrade from the CLI ([upgrade notes](https://github.com/jeger-ai/opengantry/blob/main/docs/CHANGELOG.md) name the replacements).
  - **One env prefix.** Every `GXT_*` session variable is `GANTRY_*` (`GXT_TMVC_ROOTS` is `GANTRY_TMVC_ROOTS_ABSOLUTE`); the legacy CLI alias bin, its env and git-config fallbacks and its skill alias are removed (`gantry`, `GANTRY_*`, `gantry.*` only); `verifyMissionAsync` is removed.
  - **YAML law files.** `gantry init` writes `MANIFEST.yaml`, `config.yaml`, `ARCHITECTURE.pointer.yaml` and `POLICY.pointer.yaml`; the 3.x JSON files are still read; `gantry migrate <file>` converts them and `gantry doctor` says when to.
  - **Machine-written evidence.** `gantry verify --record` writes a run record a rowless mission is verified by; trace rows are optional.
  - **Hooks and scripts call the CLI.** One-line hook shims (`gantry hook <name>`), `gantry ci …` in CI, the runtime helper scripts removed.
  - **Structural law.** `gantry arch check` gains `budget`, `owner`, `registry`, `dependency` and `duplicate` rules with a ratcheting baseline; registries under `.gitagent/registry/`.
  - **Packages.** `core`, `git`, `cage`, `plane`, `verify` and `missions` are workspace packages; `src/cli` is only the command line and the MCP server. Zod replaces ajv, there is one output reporter, and a conformance suite freezes the public commands.
  - **One path law.** The cage, mission scope and `gantry verify --contract` decide whether a path may change with one rule table in core. One behaviour change: a directory named like a protected file (`.env/`, `x.pem/`) now has its contents protected too.
  - **Org perimeter applied.** The org policy's `manifest_constraints.perimeter_protected_add` was accepted and ignored. Its paths are now protected by `gantry perimeter` and by trusted automation, and an org policy that cannot be read fails `gantry perimeter --ci`.
  - **Parked.** The contract drift index, contract preflight, defensive profiles and virtual capture live under `examples/`; `better-sqlite3`, `sqlite-vec`, `ajv` and `ajv-formats` are gone from the dependencies.
  - **Cage.** Dependency freeze (`dependencies: revert`, `--lock-deps`), scope mode (`allow_only:`, `--allow-only`), `gantry verify --contract` without `.gitagent/`.
  - **Plan adapters.** `gantry adapt --from lights-on` turns a plan's file lists into a `verify.yaml` and the cage scope for that step.
  - **Test integrity.** A `tests` section in `verify.yaml` fails a change that deletes tests, lowers the assertion count, adds `.skip`/`.only`, asserts `true` or swallows errors in an empty catch.
  - **Standalone verify in CI.** `gantry verify --contract --format sarif|junit` prints the result for code scanning and test dashboards; `--sign keyless` signs it with Sigstore through the CI job's OIDC identity, and `--check-result --certificate-identity` checks who signed it. The new package `@jeger-ai/opengantry-verify` ships it on its own: `npx @jeger-ai/opengantry-verify --base origin/main`, and a typed library API.
  - **Dependency bumps without a mission.** Dependabot's npm bumps pass the mission checks under the new trusted-automation kind `dependency_update`, which refuses anything beyond a bump.
  - **Read guard.** `gantry-cage read-guard` is a Claude Code and Cursor hook that refuses tool calls reading `.env` files, git credentials, SSH keys and cloud credentials, so they never reach the model.
  - **Dependencies:** `@modelcontextprotocol/sdk` 1.32.1 at least (earlier versions have published advisories), `@clack/prompts` 1.8 and zod 4.6.7; hono 4.13.13 in the lockfile.

## 3.9

- **3.9.0** Two new cage commands bring the cage to every agent: `gantry cage check` checks commits and `gantry cage watch` asks you about every change to a protected file on disk.
  - **`gantry cage check`** checks the commits in `base..head` against the cage rules and exits `3` when one changes a protected path, so the cage reaches every agent whose work ends in a commit, including IDE, desktop and cloud agents that cannot be wrapped. The rules come from the base commit, every commit in the range counts, and `--json` emits a digest-only report. Full package only. The docs now lead with the check in CI and keep the session cage for scripted, non-interactive runs.
  - **`gantry cage watch`** watches the protected files on disk in its own terminal, gitignored `.env` and `.git` hooks included, and asks you to accept or reject every change; no answer within 20 seconds restores it, accept applies only to the content shown, and a path rejected three times is restored without asking. Full package only.
  - **Session push guard** also refuses a push whose commits rename a protected file away or edit a protected path inside a merge commit.
  - **Documentation reorganized** into cage, start, guides, concepts and reference sections, with navigation built from frontmatter and a structure check in validate. Old page paths remain as pointers.
  - **Cage on macOS.** The cage resolves its root to the real path, so a root reached through a symlink, as every macOS temp directory is, keeps its git control rules. A macOS CI job runs every cage test. Linux and macOS are the tested platforms; Windows is not supported yet.
  - **Shipped CI** installs the iii integration example's dependencies before verifying missions, and skips the example's steps in repositories that do not have it.
  - **Dependencies:** yaml 2.9.1 and `@modelcontextprotocol/sdk` 1.32.1 (lockfile only), `@eslint/js` 10.0.1 for development, and TypeScript 7.0.2 in the iii integration example.
  - **Gates in linked worktrees.** Gate commands and test processes no longer inherit repository-locating `GIT_*` variables from hooks, so a gate run from a hook in a linked worktree acts on the repository at its working directory.

## 3.8

- **3.8.3** The standalone cage command is `gantry-cage`; `opengantry-cage` stays as an alias in the full package. Both packages are published through npm trusted publishing with provenance. zod 4 inside the MCP server.
- **3.8.2** The cage survives being stopped: SIGTERM, SIGHUP and non-terminal SIGINT terminate the agent's whole process tree and restore, and the next run recovers from a `kill -9` through a hash-verified journal. A protected file the snapshot cannot hold now stops the cage with exit `2` instead of running unprotected. The cage ships on its own as `@jeger-ai/opengantry-cage`. A protected path rewritten again after 3 live restores halts the agent (exit `4`, `--contest-limit`, `contest_limit:`), and `.cage.yaml` gains a top-level `mode:` default for its own entries. No 3.8.1 was published.
- **3.8.0** Per-project cage rules: `.cage.yaml` adds paths and globs, can only add protection, protects itself and fails closed. `gantry cage suggest` proposes rules for review. `--allow-override <path>` relaxes one path for one run, always announced.

## 3.7

- **3.7.1** The cage restores protected paths live during interactive sessions and refuses `git push` of them from inside the session.
- **3.7.0** Zero-config `gantry cage -- <cmd>` restores CI configs, `.env*`, git hooks and config, and manifest forbidden zones after an agent run, reports lockfile changes, and exits `3` on tampering.

## 3.6 to 3.0

- **3.6.0** Typed `tsc` and `eslint` gate adapters fail closed on chained commands. `gantry hooks install` makes the pre-commit scope check block. Optional local contract drift index.
- **3.5.0** Byte-identical Cursor MCP launcher. `gantry verify --format sarif|junit` writes only the document on stdout. Advisory, fail-open contract preflight.
- **3.4.0** Mission contracts: a Planner-sealed, tighten-only scope and import cage per mission, with `gantry contract propose|check|show` and `gantry legislate --from-intent`.
- **3.3.0** Git-native org control plane: tighten-only org policy floor, compliance ledger on `refs/gxt/ledger` with a SOC 2 export, cross-repository `depends_on`. Breaking for the kernel: `verifyMission` is async.
- **3.2.6** `gantry report` localhost dashboard. Findings schema v3. Pluggable gate execution in `verifyMission`.
- **3.2.3** The manifesto, and graph terminology for missions and retry edges.
- **3.2.2** Breaking: the package exposes only `.` (the CLI) and `./kernel`. Kernel library with `evaluateScope`, `verifyMission` and HMAC verdict tokens.
- **3.2.1** `gantry legislate` as the single entry point, with gap analysis built in.
- **3.2.0** Interrogation gate: legislation refuses to proceed until every computed gap has an operator answer. Signed receipt attribution and CI export.
- **3.1.1** `gantry pin` and `unpin`, an active-mission banner, `gantry receipt list|show`.
- **3.1.0** Hash-only flight telemetry, `gantry attest` and `verify --receipt`, `doctor --policy`. `bounded_content` trusted automation. Advisory performance judge.
- **3.0.1** Documentation cleanup and discovery scanner hardening.
- **3.0.0** A domain-agnostic governance layer: `gantry init --discover`, `gantry blueprint`, `gantry perimeter check`, the content adapter, and the standard `findings[]` envelope.

## 2.x

- **2.7.0** Quality and governance consolidation: typed verify failures, a single verify pipeline, `GantryUserError` naming.
- **2.6.0** Defensive profile presets and severity tiers; file-scope, churn and test-to-code guards; profile onboarding in `gantry init`.
- **2.5.0** Generic `arch check` roots, a `TARGET_ARCHITECTURE.yaml` scaffold, schema 0.2.0, the net lines-changed guard.
- **2.4.0** `gantry arch fetch`, `gantry verify --format sarif|junit`, `TARGET_ARCHITECTURE.yaml` with `gantry arch check`, the advisory architecture rubric.
- **2.3.1** Breaking: Planner and Executor naming (`gantry planner`, `.gitagent/planner/`, `EXECUTOR_LOG.md`, `GXT_PLANNER_*`, `GXT_EXECUTOR_*`). MCP write guard, break-glass, optional Planner signature tier.
- **2.3.0** Generated dogfood scripts, audience-tagged `start`, doctor checks for `EXECUTOR_LOG.md`, a unified verify failure contract. The deprecated `upgrade --apply` and `--dry-run` parent flags were removed.
- **2.2.5** Quality remediation: recursive test discovery, dead code removal.
- **2.2.4** Unified `gantry` naming; positioning as vendor-neutral local governance, distinct from Gantry.io.
- **2.2.3** Declarative `trusted_automation` policy.
- **2.2.2** The public time-to-scaffold benchmark.
- **2.2.1** One verify-failure contract; race-safe `context-feed` writes.
- **2.2.0** `gantry context-feed`, `gantry audit-rigor`, virtual capture.

## 1.x and earlier

- **1.1.0** Mission isolation, stale trace evidence, `verify --json`, doctor substrate drift.
- **1.0.0** `gantry init --tutorial`, global `--audience`.
- **0.9.0** `gantry start`, `verify --fix`, `status --json`, `onboarding`, `GXT_*` error codes.
