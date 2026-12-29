---
title: "How OpenGantry works"
description: "The mission graph in one page: a Planner-approved mission, an executor working inside its scope, and gantry verify as the deterministic referee."
section: start
order: 1
---

# How OpenGantry works

OpenGantry is the open-source `gantry` CLI. It runs in your repository and your CI, not in a hosted console. It adds three things to the gates you already have:

```text
OpenGantry = scoped work order + shell gates + structured verify output
Executor   = the worker (Cursor, Claude Code, a CI bot, a human developer)
```

## The mission graph

Everything revolves around a **mission**: a YAML file under `.gitagent/missions/` that declares the intent, which paths may be edited, and which shell command must pass.

```mermaid
flowchart LR
    A[Planner commits mission YAML] --> B[Executor works in scope]
    B --> D[gantry verify --record]
    D -->|fail| E[findings JSON → agent retries]
    D -->|pass| F[Run record, committed]
```

Three roles keep the duties separate:

| Role | Who | Does |
|------|-----|------|
| **Planner** | A human with an allowlisted Git email, or the Mission Architect in IDE chat drafting for them | Writes the mission with `gantry legislate` and commits it with an `[MSN-NNNN]` subject before any work starts |
| **Executor** | An agent or a developer | Edits only inside the mission scope and commits as `[MSN-NNNN]` |
| **Verifier** | `gantry verify`, separate from whoever edited | Runs the gate, checks the scope and the Planner commit, writes the run record, and returns pass or structured `findings[]` |

## Terms in plain English

| Term | What it actually is |
|------|---------------------|
| **Mission** or **contract** | The mission YAML: allowed paths, forbidden paths and a required `gate_command`. It is a Git-locked work order, not design-by-contract in source code. |
| **Legislate** | Write that YAML with `gantry legislate` and lock it with a Planner commit before work starts |
| **TMVC** | The mission's edit scope: the `tmvc_roots` an executor may touch |
| **Forbidden zones** | Paths no executor may touch, such as the governance files themselves |
| **Governance** | Hooks and `gantry verify`, which fail when a forbidden zone is touched, the gate fails, or the approval or the evidence is missing; not a committee |
| **Verdict** | Pass or fail from shell gates plus evidence checks; on fail, a `findings[]` JSON envelope |

## What lives in your repository

| File | Role |
|------|------|
| `.gitagent/missions/MSN-NNNN.<slug>.yaml` | One mission: scope and `gate_command` |
| `.gitagent/foreman/MANIFEST.yaml` | Skills, their edit roots, forbidden zones and risk tiers |
| `.gitagent/planner/RULES.md` | Governance rules every agent reads first |
| `.gitagent/runs/MSN-NNNN.json` | The run record: which commit and tree the checks passed on |
| `EXECUTOR_LOG.md` | Output of `gantry runtime exec`, context requests, and the quotes of older missions |
| `TARGET_ARCHITECTURE.yaml` | Perimeter rules: import layers for code, patterns for content |
| `AGENTS.md` | Entry point every agent tool reads: RULES and MANIFEST before acting |

## Why not just tests and CI?

You keep `npm test` and your CI. OpenGantry makes them usable when an agent runs the work:

| Who runs the work | What happens on failure |
|-------------------|-------------------------|
| A developer | Reads stderr, parses the stack trace, fixes the code |
| An agent with plain tests and CI | Misreads unstructured stderr, guesses at fixes and loops while someone senior babysits |
| An agent with OpenGantry | Same gates; `gantry verify --json` returns `findings[]` with the file, line and a hint |

| You already have | Still missing for agents | OpenGantry adds |
|------------------|--------------------------|-----------------|
| Tests and CI | Structured failure an agent can retry on | `findings[]` envelope |
| Pull request CI | A declared edit blast radius | Scope and forbidden zones in the mission |
| Code review | A record of what was approved and what was checked | A Planner commit and a run record in Git. Verify fails on a forbidden zone and warns about changes outside the mission's edit roots |

## Two steps, any domain

The graph is the same for TypeScript imports and for marketing copy. The `domain` in `TARGET_ARCHITECTURE.yaml` picks the rules:

| Step | Command | Output |
|------|---------|--------|
| Rules | Write `TARGET_ARCHITECTURE.yaml` with `domain: code\|content` | Import-layer or pattern rules, reviewed like code |
| Audit | `gantry arch check`, or `gantry verify --json` | Pass, or the `findings[]` envelope |

Details: [Perimeters and domains](../concepts/perimeters.md).

## Where the cage fits

[The cage](../cage/index.md) needs none of this: `gantry cage check` fails a pull request whose commits change CI configs, secrets, test-runner config, git hooks or your own protected paths, `gantry cage watch` asks you about every change to those files on disk while you work, and the session cage restores them during scripted agent runs. Missions add what the cage cannot: a scope for each task, work approved before it starts, and evidence a reviewer can check in CI.

Install the CLI and run the tutorial next: [Install](install.md).
