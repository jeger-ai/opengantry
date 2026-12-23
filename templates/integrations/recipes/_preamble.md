# Agent Integrations (GXT wrapper)

OpenGantry is **tool-agnostic** and **vendor-neutral** — any agent that can run shell commands can participate in the GXT graph. Governance is **local-first**: missions, gates, and **Gantry Git hook** enforcement run in your repository, not through a hosted agent dashboard.

## Universal rule

1. Planner legislates a mission under `.gitagent/missions/` (IDE chat: [`.gitagent/planner/MISSION-ARCHITECT.md`](.gitagent/planner/MISSION-ARCHITECT.md) — one copy-paste `gantry legislate` command).
2. Bootstrap mission-scoped runtime env before executor execution.
3. Commit the work as `[MSN-NNNN]`.
4. Finish with `gantry verify --mission <path> --record` and commit the run record, before merge and before claiming done.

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
