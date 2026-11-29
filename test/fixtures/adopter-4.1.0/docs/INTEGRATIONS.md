# Agent Integrations (GXT wrapper)

OpenGantry is **tool-agnostic** and **vendor-neutral** — any agent that can run shell commands can participate in the GXT graph. Governance is **local-first**: missions, gates, and **Gantry Git hook** enforcement run in your repository, not through a hosted agent dashboard.

## Universal rule

1. Planner legislates a mission under `.gitagent/missions/` (IDE chat: [`.gitagent/planner/MISSION-ARCHITECT.md`](.gitagent/planner/MISSION-ARCHITECT.md) — one copy-paste `gantry legislate` command).
2. Bootstrap mission-scoped runtime env before executor execution.
3. Append trace evidence to `EXECUTOR_LOG.md`.
4. Finish with `gantry verify --mission <path>` (full verify before merge / claiming done).

```bash
gantry runtime exec --mission .gitagent/missions/MSN-0001.<slug>.yaml -- <your-agent-command>
source scripts/gxt-runtime-env.sh .gitagent/missions/MSN-0001.<slug>.yaml
gantry runtime env --mission .gitagent/missions/MSN-0001.<slug>.yaml --json
```

## Enforcement boundary

| Tier | Mechanism | What it actually traps |
|------|-----------|------------------------|
| **Process-boundary** | `gantry runtime exec` | TMVC roots + forbidden zones for subprocess executors |
| **Deterministic hook** | Tool hooks (Cursor `beforeShellExecution` on law/manifest paths) | Shell writes to `.gitagent/foreman/`, `.gitagent/planner/RULES.md` |
| **Advisory** | Rules / `AGENTS.md` / tool memory | IDE Agent Write/Edit — LLM compliance, not kernel enforcement |

IDE agent file edits are not TMVC-trapped unless the tool runs inside `runtime exec`.

## Canonical context files

| File | Role |
|------|------|
| `AGENTS.md` | Cross-tool entry: read RULES + MANIFEST before acting |
| `.gitagent/planner/AGENT-SETUP.md` | One-shot agent bootstrap (harness-agnostic) — set up / adopt OpenGantry |
| `.gitagent/planner/RULES.md` | Governance law |
| `.gitagent/foreman/MANIFEST.yaml` | Routing map (TMVC roots, forbidden zones) |

## Shared session variables

| Variable | Purpose |
|----------|---------|
| `GANTRY_PLANNER_EMAILS` | Comma-separated Git author emails allowed to legislate |
| `GANTRY_MISSION` | Optional mission path for `gxt-runtime-env.sh` |
| `GXT_*` | Emitted by `gantry runtime env` |

---

## Per-tool closed graph

### Cursor

- **Context injection:** `.cursor/rules/opengantry-gxt-substrate.mdc` (`alwaysApply: true`); `.cursor/hooks.json` — `sessionStart` mission scope + `beforeShellExecution` fallback guard; `.cursor/mcp.json` — `./scripts/mcp-launcher.sh`. The `mcp.json` payload is byte-identical for the specimen and adopters. There is no parity exemption for that file. Do not point Cursor at a raw `node` binary. The launcher `exec`s an installed `gantry mcp serve` on `PATH` outside the repository that satisfies the `SUBSTRATE.version.json` pin, never a build inside it; `GANTRY_MCP_LOCAL_BUILD=1` runs local `dist/cli` (the git hooks ignore it).
- **Mission Architect:** `/gantry` macro (do not use `/plan` — Cursor native Plan Mode); implicit activation when user asks to **write/edit code** with no pinned mission. Follow `.gitagent/planner/MISSION-ARCHITECT.md`.
- **One-shot setup:** `.gitagent/planner/AGENT-SETUP.md` (all harnesses) or Cursor skill `.cursor/skills/setup-opengantry/` — user can say *"set up OpenGantry for this project"*.
- **MCP legislation:** `gxt_draft_legislation` → semantic chat approval → `gxt_execute_legislation` → Planner commit → `gxt_check_signature` → `gxt_pin_mission`.
- **Verify remediation:** `gxt_verify` returns `error_code`, `fix_hints`, `next_actions` on failure; CLI equivalent: `gantry verify --mission … --fix`.
- **Session bootstrap:**

```bash
scripts/gxt-pin-mission.sh .gitagent/missions/MSN-0001.<slug>.yaml
source scripts/gxt-runtime-env.sh
```

- **Enforcement:** Advisory for Agent edits; MCP two-step gate for legislation; shell hook fallback for non-MCP paths; use `runtime exec` for headless CLI/SDK runs.
- **Gotcha:** Enable hooks **and** MCP in Cursor Settings; restart if they do not load (**Output → Hooks**).

Headless: `gantry runtime exec --mission .gitagent/missions/MSN-0001.<slug>.yaml -- cursor agent "<task>"`

Vendor docs: https://cursor.com/docs/agent/hooks

---

## Closed-graph checklist

1. `gantry init` + `export GANTRY_PLANNER_EMAILS="$(git config user.email)"` + `gantry doctor`
2. `gantry legislate "<intent>" --msn MSN-NNNN --skill-key <key>` → Planner `[MSN-NNNN]` commit
3. Bootstrap: `source scripts/gxt-runtime-env.sh .gitagent/missions/<file>.yaml`
4. Executor executes; append PASS quotes to `EXECUTOR_LOG.md`
5. `gantry verify --mission .gitagent/missions/<file>.yaml`
6. `git push` (pre-push uses `--pre-push` handoff semantics)

## External IDE skills

Optional third-party skill packs belong on the **local IDE edge** (gitignored), not in GXT substrate or init templates. All edits are zero-trust until deterministic gates pass. Optional `[SKILL-EXEC]` lines in `EXECUTOR_LOG.md` are reviewer context only — see `.gitagent/planner/RUNTIME.md`.

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| `NO_MSN_COMMITS` on push | Planner `[MSN-NNNN]` commit modifying the mission file; set `GANTRY_PLANNER_EMAILS` |
| Pre-push OK, full verify fails trace | Fill `EXECUTOR_LOG.md`; align `trace_rows`; re-run full verify |
| `PLANNER_IDENTITY_UNCONFIGURED` | `export GANTRY_PLANNER_EMAILS="$(git config user.email)"` |

Integration compat verified by OpenGantry release — run `gantry doctor` to check the repository's setup.
