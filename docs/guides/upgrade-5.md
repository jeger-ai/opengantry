---
title: "Upgrade from 4.x to 5"
description: "The order of the upgrade from OpenGantry 4.x to 5, and what changes for commands, scripts, CI and code that uses the libraries."
section: guides
order: 16
---

# Upgrade from 4.x to 5

**Do not wait with this upgrade if you use the session cage or `cage watch` with a scope** (`--allow-only`, or `allow_only:` in `.cage.yaml`). In every 4.x version they can delete files of yours: when the agent removes a line from `.gitignore`, the cage takes the files that line had hidden, for example a local database, `data/` or `*.key`, for new ones and deletes them. Git has no copy of ignored files. Without a scope there is a rarer loss in 4.x: a protected file the cage could not read when it started, such as a `.env` without read permission, is deleted when it becomes readable during the run. After a killed session, the next run overwrites your later edits of protected files. Fixes ship for 5.x only. Until you upgrade, run 4.x without a scope and keep a backup of ignored and protected files.

**If you use only the cage,** in a repository without `.gitagent/`, the repository needs no upgrade: run version 5 (`npx @jeger-ai/opengantry-cage@5 -- <cmd>`, or `npm install -g @jeger-ai/opengantry-cage@5`) and put `--` before the command.

Missions, contracts, run records and signatures from 4.x stay valid. What changes is how you call the cage, a few removed flags, the exit code of usage errors, and the library API. Upgrade the repository first, then adapt your scripts.

## Upgrade the repository

The git hooks of a 4.1 repository refuse gantry 5, and those of a 5.x repository refuse gantry 4 (the hooks of 4.0 run any version). Work on a new branch, keep 4.x installed until step 4 and run the new version through `npx`:

```bash
# 1. Stage the new files and draft the upgrade mission
npx -y @jeger-ai/opengantry@5 upgrade plan --stage

# 2. Review .gitagent/.upgrade-tmp/, then approve: a Planner commit of the mission file only
git add .gitagent/missions/MSN-9000.upgrade-v5.0.1.yaml
git commit -m "[MSN-9000] approve substrate upgrade to v5.0.1"

# 3. Write the files; the version pin moves last
npx -y @jeger-ai/opengantry@5 upgrade apply --mission .gitagent/missions/MSN-9000.upgrade-v5.0.1.yaml

# 4. Install 5 before the next commit
npm install -g @jeger-ai/opengantry@5

# 5. Commit the upgrade; the mission pin is ignored from now on, so stop tracking one that 4.x committed
git rm -q --cached --ignore-unmatch .gitagent/missions/.active-mission
git add -A
git commit -m "[MSN-9000] apply substrate upgrade to v5.0.1"
gantry doctor

# 6. Record the check, before you open the pull request
gantry verify --mission .gitagent/missions/MSN-9000.upgrade-v5.0.1.yaml --record
git add .gitagent/runs/MSN-9000.json
git commit -m "[MSN-9000] Run record"
```

The mission takes the first free id from 9000 on; the plan prints its real name and the next command.

- **A commit before step 4 is refused.** The hook names the version to install. If 5 is already your global version, `gantry upgrade plan` of 4.1 having told you to install it, go back with `npm install -g @jeger-ai/opengantry@4.1.1` and start at step 1.
- **`apply` writes what the Planner approved.** It refuses when the list of files in the mission, or a staged file, has changed since that commit. If you run the plan again, it uses the same mission file, and the Planner commits it once more.
- **If `apply` is interrupted or fails, run it again.** The staged files stay until the pin is written.
- **Your global install serves every repository.** After step 4 the hooks of repositories still on 4.x refuse until you upgrade those too ([Install](../start/install.md#upgrade-the-substrate)).
- **CI:** the upgrade replaces `gxt-validate.yml`, and `gxt-attest-ingest.yml` if you have it, so that they install `@jeger-ai/opengantry@^5`. Local edits to these files are replaced as well. Change the version in workflows you wrote yourself. `gxt-attest-ingest.yml` runs verify with `--ci`, which asks every mission for answered questions. The upgrade mission has none, so that one check fails on the upgrade's pull request; `gxt-validate.yml` decides.
- **Open missions:** merge the upgraded base branch into theirs. The approval stays valid, and `gantry verify --record` works with 5. A mission in which somebody changed the gate, the skill, the answers or the declared paths after the approval needs the Planner's commit again.
- **Your agents' instructions stay at the 4.x text.** `gantry upgrade` does not touch `RULES.md`, `MISSION-ARCHITECT.md`, `.gitagent/missions/README.md`, `AGENTS.md` and `docs/INTEGRATIONS.md`, for you may have edited them; the plan of step 1 lists the files of yours that differ from the new version, except `docs/INTEGRATIONS.md`, which `gantry init` composes for your agents. The first two still tell an agent to fill trace rows from `EXECUTOR_LOG.md`; missions of 5 have none. Compare them with the new text and take it over in a Planner commit:

  ```bash
  T="$(npm root -g)/@jeger-ai/opengantry/templates/.gitagent"
  for f in planner/RULES.md planner/MISSION-ARCHITECT.md missions/README.md; do diff -u ".gitagent/$f" "$T/$f"; done
  ```

## Protect test-runner config in your manifest

Files such as `conftest.py` or `vitest.config.ts` can switch tests off without touching a test. The cage protects them in every repository, with nothing to set up. New repositories also list them as Tier-3 in the manifest, so work on them needs the Planner. The upgrade does not edit your manifest; to get the same, add this to `path_risks` in `.gitagent/foreman/MANIFEST.yaml` with a Planner commit:

```yaml
path_risks:
  "**/pytest.ini": Tier-3
  "**/tox.ini": Tier-3
  "**/setup.cfg": Tier-3
  "**/pyproject.toml": Tier-3
  "**/conftest.py": Tier-3
  "**/vitest.config.*": Tier-3
  "**/vitest.workspace.*": Tier-3
  "**/jest.config.*": Tier-3
  "**/.mocharc.*": Tier-3
```

A key with `*` is a glob in 5; in 4.x every key was a path prefix.

## Narrow the forbidden zones in your manifest

The starter manifest of 4.x forbids all of `.gitagent/` for the `ui` and `logic` skills, the run record of a mission included. So `gantry cage` removes the record that `gantry verify --record` writes inside it, and `gantry cage check` fails every pull request with a mission. In the same Planner commit, replace `.gitagent/` in `forbidden_zones` by the files that belong to the Planner:

```yaml
forbidden_zones: [.gitagent/foreman/, .gitagent/planner/, .gitagent/out-of-scope/, .gitagent/config.yaml, src/auth/, src/core/, src/db/schema/]
```

The mission files stay safe: verify compares each with its approval.

## Commands and scripts

| 4.x | 5 |
|-----|---|
| `gantry cage npm test` | `gantry cage -- npm test`. The command always follows `--`, also for `gantry-cage` |
| Exit 1 for a wrong command line | Exit 2 for an unknown command or option, a missing value or argument, and a wrong `--format` of `gantry verify`. Exit 1 still means that a check failed |
| Exit 1 when `.gitagent/foreman/MANIFEST.yaml` is missing | Exit 2 with `GXT_MANIFEST_MISSING` |
| Exit 0 from `gantry ledger verify`, `list`, `export`, `push` and `fetch` when they fail | Exit 1 |
| `gantry verify --mission <file>` ignores options of `--contract`, such as `--base` or `--check-result` | Exit 2. The base of a mission is `--base-ref` |
| `gantry verify --contract` ignores options of a mission, such as `--record` or `--ci` | Exit 2 |
| `--check-result` with an empty `--allowed-signers` or `--certificate-identity` checks no signature | Exit 2 |
| `--check-result` with an empty file name runs the checks instead | Exit 2 |
| `gantry ci verify-missions --head <commit>` judges the checkout, whatever it names | Exit 2 when a mission needs verifying and it is not checked out. Commit the run record |
| `gantry legislate` writes a `PENDING` trace row, which you replace by a quote from `EXECUTOR_LOG.md` | It writes none: `gantry verify --record` writes the evidence. Missions with trace rows are verified as before |
| `gantry -V` | `gantry --version` or `gantry -v` |
| `gantry verify --json-out <file>` | `gantry verify --json > <file>` |
| `gantry verify --require-interrogation` | `gantry verify --ci`, or `GANTRY_REQUIRE_INTERROGATION=1` |
| `gantry verify --commit`, `gantry verify --cwd` | Removed. The break-glass note goes on `HEAD`, and the gate runs in the repository |
| `gantry runtime exec --cwd`, `--executor-log`, `--append` | Removed. The worker runs in the repository and its output goes to `EXECUTOR_LOG.md` |
| `gantry init --docs-path`, `--arch-source`, `--arch-location` | Removed. The init wizard asks for them |

Changes in behaviour. If CI calls `npx` without a version, the first two come at release:

- **`gantry cage check` fails more often.** Changes to test-runner config count: `pyproject.toml`, `conftest.py`, `pytest.ini`, `vitest.config.*`, `jest.config.*` and others. A Python project meets this with every dependency change. The check has no override: it tells the reviewer to look, and blocks a merge only where you made it a required status.
- **`verify.yaml` sees more:** more forms of a skipped test and of an import, and lines that `.gitattributes` hides from a diff.
- **An approval covers the whole mission.** After the Planner's commit, a change to the gate, the skill, the answers, the declared paths or the dependencies fails with `GXT_CONTRACT_TAMPERED`; 4.x sealed the contract block only.
- **More pull requests need a mission or a signature.** A change in a forbidden zone of any skill or of the org policy needs a mission, also where no skill has its edit roots, such as `src/auth/` in the starter manifest ([how to change such a path](../concepts/scope.md#forbidden-zones)). With a pinned org policy, the job `msn_commits` needs the policy cache too, as `mission_verify` did. Deleted and oddly named files count for `verify-missions`. `gantry perimeter --ci` always protects `.gitagent/config.*` and the Planner's files, and takes an SSH signature only from a key in `PLANNER.signing.pub` on the base branch ([Planner identity](../start/install.md#planner-identity)).
- **Generate the settings of `gantry cage policy` again.** They deny more paths.
- **An approval covers one pull request.** `gantry ci verify-missions` refuses a mission whose Planner commit is already on the base branch. If a mission spans several pull requests, the Planner commits its file again in each.
- **`gantry runtime exec` reads a zone with `*` or `?` as a glob,** as verify does. 4.x took it as a path, so it matched nothing.
- **Signals reach what gantry runs.** On SIGINT, SIGTERM or SIGHUP, `gantry verify`, `gantry runtime exec` and `gantry npm ci` stop their command, then end by the signal. One that ignores SIGTERM is killed after 3 seconds.
- **A typo or an unknown key in `.gitagent/config.yaml` stops the check** with `GXT_PARSE_ERROR`. 4.x read `planner_signature: required` as `off`.
- **A zone or edit root such as `/infra/` is refused:** it covered no path. Write `infra/`.
- **A half-filled `POLICY.pointer.yaml` stops the check** with `GXT_POLICY_UNPINNED`. 4.x went on without the policy when `pinned_commit` was a branch or a short commit id. Fill in `source.url`; write the full commit id, or put the branch into `source.ref` and empty `pinned_commit` and `bundle_sha256`; then run `gantry policy pull`.
- **The cage stops when it cannot read the manifest's directory.** In 4.x it ran without the manifest's forbidden zones.

Output of `--json`, SARIF and JUnit, the `GXT_*` codes and the other exit codes of checks stay the same. Schema error messages have new wording.

## Libraries

`@jeger-ai/opengantry-verify` and `@jeger-ai/opengantry/kernel` are written with [Effect](https://effect.website). A function that reads files, runs git or signs returns an Effect and has a new name that ends in `Effect`, so code written for 4.x stops at the import. You run it with the `Effect` and the live layer the same package exports:

```ts
// 4.x
import { runVerifyContract } from "@jeger-ai/opengantry-verify";
const result = runVerifyContract({ cwd: repo, base: "origin/main" });

// 5
import { Effect, VerifyLive, runVerifyContractEffect } from "@jeger-ai/opengantry-verify";
const result = await Effect.runPromise(runVerifyContractEffect({ cwd: repo, base: "origin/main" }).pipe(Effect.provide(VerifyLive)));
```

Use the `Effect` from the package, not your own copy of `effect`: the package carries its own runtime.

| 4.x | 5 |
|-----|---|
| `runVerifyContract`, `checkVerifyResult`, `writeVerifyBaseline`, `parseVerifyContract`, `adaptPlan`, `contentDigestAt`, `verifyFactoryCandidate` return a value or throw | `runVerifyContractEffect`, `checkVerifyResultEffect` and so on; run them as above |
| `signVerifyResultKeyless`, `checkKeylessSignature` return a Promise | `signVerifyResultKeylessEffect`, `checkKeylessSignatureEffect`; `VerifyLive` includes the Sigstore client |
| `await verifyMission(input)` from the kernel | `await Effect.runPromise(verifyMissionEffect(input).pipe(Effect.provide(KernelLive)))` |
| `loadGovernanceBundle`, `buildVerifyResultPayload` | `loadGovernanceBundleEffect`, `buildVerifyResultPayloadEffect`; `evaluateScope` stays a plain function |
| `options` of `verifyMission` accept `json`, `sign`, `exportPath` and other flags of the command, and ignore them | Only what a verify evaluates. Remove the rest: TypeScript names them in an object literal, not in a variable you pass |
| `error instanceof GantryUserError` | `isRefusal(error)` of the same package. `gxtCode`, `message`, `hint` and `exitCode` are the same. A file that cannot be read fails with a tagged error (`_tag` `NotFound`, `TransientIo` or `FsFailed`) |
| `verifyInput.parse(value)` (zod) | `Effect.runSync(decodeVerifyInputEffect(value))`: refuses unknown keys as before and returns a `VerifyInput` |
| `COMMITLY_GATE_SCHEMA` | Removed. Use `GATE_SCHEMA`; contracts with the older name are still read |

Search for every call of these functions. One that is made only for its exception, such as `parseVerifyContract(text, file)` in a `try`, needs `await Effect.runPromise(…)` like the others: an Effect that nobody runs checks nothing.

`verifyResultSarif`, `verifyResultJUnit`, `verifyDependenciesProblem`, the schema constants and the result types are unchanged.

Every single change is in the [changelog](https://github.com/jeger-ai/opengantry/blob/main/docs/CHANGELOG.md).
