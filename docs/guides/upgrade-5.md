---
title: "Upgrade from 4.x to 5"
description: "The order of the upgrade from OpenGantry 4.x to 5, and what changes for commands, scripts, CI and code that uses the libraries."
section: guides
order: 16
---

# Upgrade from 4.x to 5

**Do not wait with this upgrade if you use the session cage or `cage watch` with a scope** (`--allow-only`, or `allow_only:` in `.cage.yaml`). In every 4.x version they can delete files of yours: when the agent removes a line from `.gitignore`, the cage takes the files that line had hidden, for example a local database, `data/` or `*.key`, for new ones and deletes them. Git has no copy of ignored files. Fixes ship for 5.x only. Until you upgrade, run 4.x without a scope, or keep a backup of ignored files.

Missions, contracts, run records and signatures from 4.x stay valid. What changes is how you call the cage, a few removed flags, the exit code of usage errors, and the library API. Upgrade the repository first, then adapt your scripts.

## Upgrade the repository

The git hooks of a 4.x repository refuse gantry 5, and those of a 5.x repository refuse gantry 4. Keep 4.x installed until step 4 and run the new version through `npx`:

```bash
# 1. Stage the new files and draft the upgrade mission
npx -y @jeger-ai/opengantry@5 upgrade plan --stage

# 2. Review .gitagent/.upgrade-tmp/, then approve: a Planner commit of the mission file only
git add .gitagent/missions/MSN-9000.upgrade-v5.0.0.yaml
git commit -m "[MSN-9000] approve substrate upgrade to v5.0.0"

# 3. Write the files; the version pin moves last
npx -y @jeger-ai/opengantry@5 upgrade apply --mission .gitagent/missions/MSN-9000.upgrade-v5.0.0.yaml

# 4. Install 5 before the next commit
npm install -g @jeger-ai/opengantry@5

# 5. Commit the upgrade
git add -A
git commit -m "[MSN-9000] apply substrate upgrade to v5.0.0"
gantry doctor

# 6. Record the check, before you open the pull request
gantry verify --mission .gitagent/missions/MSN-9000.upgrade-v5.0.0.yaml --record
git add .gitagent/runs/MSN-9000.json
git commit -m "[MSN-9000] Run record"
```

The mission takes the first free id from 9000 on; the plan prints its real name and the next command.

- **A commit before step 4 is refused.** The hook names the version to install.
- **If `apply` is interrupted or fails, run it again.** The staged files stay until the pin is written.
- **Your global install serves every repository.** After step 4 the hooks of repositories still on 4.x refuse until you upgrade those too ([Install](../start/install.md#upgrade-the-substrate)).
- **CI:** the upgrade replaces `gxt-validate.yml`, and `gxt-attest-ingest.yml` if you have it, so that they install `@jeger-ai/opengantry@^5`. Local edits to these files are replaced as well. Change the version in workflows you wrote yourself. `gxt-attest-ingest.yml` runs verify with `--ci`, which asks every mission for answered questions. The upgrade mission has none, so that one check fails on the upgrade's pull request; `gxt-validate.yml` decides.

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
| `--check-result` with an empty `--allowed-signers` or `--certificate-identity` checks no signature | Exit 2 |
| `gantry legislate` writes a `PENDING` trace row, which you replace by a quote from `EXECUTOR_LOG.md` | It writes none: `gantry verify --record` writes the evidence. Missions with trace rows are verified as before |
| `gantry -V` | `gantry --version` or `gantry -v` |
| `gantry verify --json-out <file>` | `gantry verify --json > <file>` |
| `gantry verify --require-interrogation` | `gantry verify --ci`, or `GANTRY_REQUIRE_INTERROGATION=1` |
| `gantry verify --commit`, `gantry verify --cwd` | Removed. The break-glass note goes on `HEAD`, and the gate runs in the repository |
| `gantry runtime exec --cwd`, `--executor-log`, `--append` | Removed. The worker runs in the repository and its output goes to `EXECUTOR_LOG.md` |
| `gantry init --docs-path`, `--arch-source`, `--arch-location` | Removed. The init wizard asks for them |

Changes in behaviour:

- **An approval covers one pull request.** `gantry ci verify-missions` refuses a mission whose Planner commit is already on the base branch. If a mission spans several pull requests, the Planner commits its file again in each.
- **Signals reach what gantry runs.** On SIGINT, SIGTERM or SIGHUP (a closed terminal), `gantry verify`, `gantry runtime exec` and `gantry npm ci` stop the command they started, then end by the signal. A command that ignores SIGTERM is killed after 3 seconds.
- **A typo in `.gitagent/config.yaml` stops the check** with `GXT_PARSE_ERROR`, as does an unknown key. 4.x read `planner_signature: required` as `off`. `gantry doctor` names the problem.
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

`verifyResultSarif`, `verifyResultJUnit`, `verifyDependenciesProblem`, the schema constants and the result types are unchanged.

Every single change is in the [changelog](https://github.com/jeger-ai/opengantry/blob/main/docs/CHANGELOG.md).
