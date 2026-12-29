---
title: "Scope: TMVC and forbidden zones"
description: "How OpenGantry declares where an executor may edit, which paths no one may touch, and how to ask for access outside the scope."
section: concepts
order: 2
---

# Scope: TMVC and forbidden zones

"Don't touch X" in a prompt is not enforceable. Auditors and security teams need edit boundaries that are declared, tied to a skill and a mission, and checked by a tool.

## Edit roots (TMVC)

The **TMVC** (target mission verification context) is the set of paths an executor may discover and edit for a mission.

- Each skill in `.gitagent/foreman/MANIFEST.yaml` declares `tmvc_roots`.
- A mission can narrow them further with `contract.tmvc_roots` ([Missions](missions.md#contracts)).
- The **effective** roots are the contract's roots when present, otherwise the skill's. Editing is allowed recursively inside each root.

## Forbidden zones

`forbidden_zones` are paths no executor may touch, whatever the roots say, such as `.gitagent/foreman/` and `.gitagent/planner/RULES.md`. Effective forbidden zones are the union of the skill's, the contract's and the org policy's. Expansion into a forbidden zone must not proceed: escalate to the Planner or fail closed.

A zone that one skill forbids is not closed to all. A change there needs a mission, and the mission's skill must be one that does not forbid it: in the manifest `gantry init` writes, `substrate` for `src/auth/`, with the paths in `contract.tmvc_roots`. An ordinary pull request that touches the zone fails `gantry ci msn-range` and `gantry ci verify-missions`. No mission can open a zone of the org policy. Where a policy is pinned and cannot be read, both checks fail (`GXT_POLICY_*`), so every CI job that runs them needs the cache of `gantry policy pull`.

The manifest also marks `path_risks` (a tier per path prefix, or per glob when the key contains `*`; the manifest `gantry init` writes puts test-runner config such as `**/conftest.py` at Tier-3), `risk_keywords` that escalate triage, and `perimeter_protected` files.

## Working outside the scope

Any access outside the effective roots needs a **context request** recorded in `EXECUTOR_LOG.md` first: the paths, the reason and the proposed files. The verifier accepts or rejects it before the access proceeds.

```bash
gantry context-request --path docs/ADOPTION.md --reason "doc sync for adoption"
gantry context-request --path <p…> --reason <text> --stage-worker-log   # also stage the log entry
```

## Where scope is enforced

Declaring scope is not the same as enforcing it. How strongly a scope holds depends on how the executor runs:

| How the executor runs | What holds the scope |
|-----------------------|----------------------|
| Under `gantry runtime exec` | A scan for changes in forbidden zones when the subprocess ends ([its limits](enforcement-boundary.md#the-process-boundary)). The edit roots are passed to it, not checked |
| Committing through hooks | `gantry hook pre-commit` on staged files: a warning by default, a rejection after `gantry hook install` or with `GANTRY_TMVC_GUARD_STRICT=1` |
| In an IDE agent's own edit tool | Advisory only: rules and `AGENTS.md` guide the agent, the kernel does not trap the write |

Every mission also passes `gantry verify` before merge. See [Enforcement boundary](enforcement-boundary.md) for the full picture.

## Changed paths at verify

Whatever held the scope while the executor worked, `gantry verify` judges what the mission's commits changed. Its contract phase lists the paths changed from the Planner stamp to the head the evidence is bound to: the run record's head for a mission verified by its record, `HEAD` with `--record` and for missions with trace rows. In CI, `gantry ci verify-missions` adds everything else the pull request changed. A later mission's commits on the same branch stay out of an earlier mission's judgement. Each path is judged by the same path law as the staged guard and `gantry runtime exec`:

| Path | Result |
|------|--------|
| In an effective forbidden zone (skill, org policy or contract) | Verify fails with `GXT_FORBIDDEN_ZONE`, one finding per path |
| Outside the effective roots | A warning; it does not fail |
| The mission file, its run record `.gitagent/runs/<MSN>.json`, `EXECUTOR_LOG.md` | Not judged |

A forbidden zone under `.gitagent/`, such as `.gitagent/foreman/`, still fails, but nothing under `.gitagent/` warns as outside the roots. A mission whose skill has no roots and that has no contract roots gets no outside-roots warnings. When the record's head is not in the clone's history, verify fails closed: fetch the full history (`fetch-depth: 0` in CI).

## Check a path

```bash
gantry runtime env --mission .gitagent/missions/MSN-0001.<slug>.yaml   # export GANTRY_TMVC_ROOTS_ABSOLUTE, forbidden zones and the log path
gantry hook pre-commit                                                 # check staged files against the pinned mission
```

Libraries and workers can call `evaluateScope` from `@jeger-ai/opengantry/kernel` to check one repository-relative path in process, against the skill and the mission's contract but not the org policy ([MCP tools and kernel](../reference/mcp-tools.md#kernel-library)).
