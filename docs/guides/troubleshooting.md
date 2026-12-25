---
title: "Troubleshooting"
description: "Fixes for common gantry verify, Planner commit, trace evidence and hook failures, plus the shape of the MCP verify payload."
section: guides
order: 11
---

# Troubleshooting

Run the failing command with `--json` to get the `GXT_*` error code and its `fix_hints`, then find it below.

## Planner commit and handoff

| Symptom | Meaning | Fix |
|---------|---------|-----|
| `NO_MSN_COMMITS` on push | The mission changed but was never Planner-stamped | Commit with a subject starting `[MSN-NNNN]` that modifies the mission file, from a Planner email (`gantry planner show` lists them). After a merge of more than 200 commits, push with `GANTRY_MSN_SCAN_DEPTH=1000 git push` (`gantry verify` has `--scan-depth`) |
| `NO_PLANNER_MSN_COMMIT` | `[MSN-NNNN]` commits exist, but none is from an allowlisted Planner email | Add the author to `.gitagent/foreman/PLANNER.allowlist` (team) or run `gantry planner set` (you), or have a Planner make the commit. `GANTRY_PLANNER_EMAILS` counts only when no file names anyone |
| `PLANNER_IDENTITY_UNCONFIGURED` | No file, setting or repository-local git identity names a Planner, as in CI | Commit `.gitagent/foreman/PLANNER.allowlist`; on your machine `gantry planner set <your commit email>` |
| `MISSION_FILE_NOT_MODIFIED_BY_PLANNER` | The newest `[MSN-NNNN]` commit from a Planner email does not touch the mission file | Add a Planner commit with that id that modifies the mission, or legislate under a fresh id ([Missions](../concepts/missions.md#the-planner-commit)) |
| Pre-push passes, full verify says `GXT_RUN_RECORD_MISSING` | The handoff worked; nobody has recorded a run yet | Commit the work, run `gantry verify --record`, commit the record |
| `gantry verify --record` wants a clean tree | Something is not committed | `git status --short` names it. After an upgrade from 4.x, `gantry init` adds the mission pin to `.gitignore` |
| `GXT_INTERROGATION_PATH_DRIFT` | A `[MSN-NNNN]` commit changed a Tier-3 path the mission does not declare | It counts also when a later commit undid it. Take that commit off the branch, or remove the mission file and let the Planner legislate it again with `--path <file>` |
| `GXT_FORBIDDEN_ZONE` | A commit of the mission changed a path that a skill, the contract or the org policy forbids | Take the change out of the branch, or do it in a mission whose skill does not forbid the path. A zone of the org policy holds for every skill: only a new version of the policy opens it ([Scope](../concepts/scope.md#forbidden-zones)) |
| `GXT_CONTRACT_TAMPERED` | The gate, skill, answers, declared paths, dependencies or contract changed after the approval | Restore the mission file, or have the Planner commit the changed one |
| `GXT_RUN_RECORD_STALE` | Code under the mission's roots changed after the record | Commit the work, run `gantry verify --record` again, commit the record |
| `an approval covers one pull request` | The mission was approved in an earlier pull request | The Planner changes the mission file, a comment line is enough, and commits it in this one |
| A message that starts with `.gitagent/config.yaml:` | A key or a value in the config cannot be read | Fix the file; `gantry doctor` names the key |
| `GXT_POLICY_UNPINNED` | `POLICY.pointer.yaml` is half filled, or its cache is missing | Fill in `source.url`, and as `pinned_commit` a full commit id or nothing; then run `gantry policy pull` and commit the pin it writes. In a pull request a new address needs [one more step](ci.md#the-pull-request-mission-check). To go without a policy, empty `source.url`, `pinned_commit` and `bundle_sha256` |
| CI says `PLANNER_IDENTITY_UNCONFIGURED`, your machine does not | Your allowlist is the local file, which Git ignores | Commit `.gitagent/foreman/PLANNER.allowlist` ([Planner identity](../start/install.md#planner-identity)) |
| Pre-push passes, full verify fails with `GXT_TRACE_PENDING` | A mission with trace rows that nobody has filled in | Quote the gate output from `EXECUTOR_LOG.md` in each row and set it to `PASS`; or let the Planner empty `trace_rows` and use a run record |
| Full verify fails after execution | A quote is wrong or the gate failed | Fix the quotes in `EXECUTOR_LOG.md`, or the code until the gate passes |

## Trace evidence

- **Formatter drift.** Verify resolves line drift in `EXECUTOR_LOG.md` on its own. Use `--strict-trace` only when you need exact line numbers. Keep the file out of your formatter ([Trace evidence](../concepts/trace-evidence.md#keep-the-log-stable)).
- **`GXT_TRACE_STALE`.** Code in the mission's roots changed after the evidence was committed. Rerun the gate, append a fresh unique line, update `trace_quote`, commit and verify again. Rebases and squashes can make historical evidence stale.
- **Migration only:** `gantry verify --skip-stale-evidence` skips the stale check.

## Gate adapters

- **`GXT_GATE_ADAPTER_MISCONFIG`.** A `tsc` or `eslint` mission has an unquoted `&&`, `||`, `;` or line break in `gate_command`. Wrap the sequence in a script, or use `gate_adapter: generic`.

## Hooks

- The pre-commit scope check is a warning by default. Set `GANTRY_TMVC_GUARD_STRICT=1` or run `gantry hook install` to block. The tracked hooks are shims for `gantry hook pre-commit|pre-push|post-checkout`; run one by hand to see what it does.
- `gantry verify --pre-push` lets a legislated mission with placeholder trace rows through for handoff. A mission without a Planner stamp still fails.
- In Cursor, restart if hooks do not load (**Output → Hooks**), and reload MCP after package upgrades ([Cursor](cursor.md#gotchas)).

## Substrate version

`gantry doctor` compares `.gitagent/foreman/SUBSTRATE.version.json` with the version bundled in your installed CLI. When the substrate is behind, it warns and exits 0, so gates that check only the exit code still pass. Upgrade with [the substrate upgrade steps](../start/install.md#upgrade-the-substrate).

## MCP verify payload

`gxt_verify` returns the same flat payload as `gantry verify --json`:

- Success: `{ "status": "passed", "phase": "full" | "pre_push_stub" | "break_glass", "exit_code": 0, … }`
- Failure: `{ "status": "failed", "phase": "<phase>", "error_code": "GXT_*", "fix_hints": [], "next_actions": [], "exit_code": N, "findings": [], … }`

The payload holds no gate output and no source text. A failed gate sets `gate_log_path`, the repository-relative path of the gate's log; each finding names its `offending_file` and `line`. Read those files for the detail.

Initialization and parse failures use `status: "failed"` with `phase: "init"`. Other MCP tools (`gxt_runtime_env`, `gxt_runtime_exec`) still return `{ "status": "error" }`.

`gantry verify --json` and `--fix` cannot be combined: the result is `GXT_INVALID_ARGUMENT` with `exit_code: 2`.

## Report a first-run problem

If something fails in your first missions, capture the step, what you expected, what happened and the `GXT_*` code from `--json`, and [open an issue](https://github.com/jeger-ai/opengantry/issues). It is the most useful adoption feedback there is.
