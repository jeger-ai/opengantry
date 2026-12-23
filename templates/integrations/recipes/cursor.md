### Cursor

- **Context injection:** `.cursor/rules/opengantry-gxt-substrate.mdc` (`alwaysApply: true`); `.cursor/hooks.json` — `sessionStart` mission scope + `beforeShellExecution` fallback guard; `.cursor/mcp.json` — `./scripts/mcp-launcher.sh`. The `mcp.json` payload is byte-identical for the specimen and adopters. There is no parity exemption for that file. Do not point Cursor at a raw `node` binary. The launcher `exec`s an installed `gantry mcp serve` on `PATH` outside the repository that satisfies the `SUBSTRATE.version.json` pin, never a build inside it; `GANTRY_MCP_LOCAL_BUILD=1` runs local `dist/cli` (the git hooks ignore it).
- **Mission Architect:** `/gantry` macro (do not use `/plan` — Cursor native Plan Mode); implicit activation when user asks to **write/edit code** with no pinned mission. Follow `.gitagent/planner/MISSION-ARCHITECT.md`.
- **One-shot setup:** `.gitagent/planner/AGENT-SETUP.md` (all harnesses) or Cursor skill `.cursor/skills/setup-opengantry/` — user can say *"set up OpenGantry for this project"*.
- **MCP legislation:** `gxt_draft_legislation` → semantic chat approval → `gxt_execute_legislation` → Planner commit → `gxt_check_signature` → `gxt_pin_mission`.
- **Verify remediation:** `gxt_verify` returns `error_code`, `fix_hints`, `next_actions` on failure; CLI equivalent: `gantry verify --mission … --fix`.
- **Session bootstrap:**

```bash
gantry mission pin .gitagent/missions/MSN-0001.<slug>.yaml
source scripts/gxt-runtime-env.sh .gitagent/missions/MSN-0001.<slug>.yaml
```

- **Enforcement:** Advisory for Agent edits; MCP two-step gate for legislation; shell hook fallback for non-MCP paths; use `runtime exec` for headless CLI/SDK runs.
- **Gotcha:** Enable hooks **and** MCP in Cursor Settings; restart if they do not load (**Output → Hooks**).

Headless: `gantry runtime exec --mission .gitagent/missions/MSN-0001.<slug>.yaml -- cursor agent "<task>"`

Vendor docs: https://cursor.com/docs/agent/hooks
