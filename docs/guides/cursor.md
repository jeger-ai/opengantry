---
title: "Cursor"
description: "Wire Cursor to OpenGantry: always-on rules, session-start and shell hooks, the MCP server, the Mission Architect and two-step legislation."
section: guides
order: 2
---

# Cursor

After `gantry init --ides cursor`, Cursor gets context, hooks and an MCP server. Enable hooks **and** MCP in Cursor Settings, and pin a mission before starting Agent work: an unpinned session only gets a reminder to legislate.

## What `gantry init` wires

| File | Does |
|------|------|
| `.cursor/rules/opengantry-gxt-substrate.mdc` | Always-applied rule pointing at the canonical files |
| `.cursor/hooks.json` | `sessionStart` injects the pinned mission's scope; `beforeShellExecution` guards governance paths and asks before a raw `gantry legislate` |
| `.cursor/mcp.json` | The OpenGantry MCP server, through `./scripts/mcp-launcher.sh` |

**MCP launcher.** Set `"command"` to `./scripts/mcp-launcher.sh`, never to a raw `node` binary. The launcher runs `gantry mcp serve` from an installed `gantry` on `PATH` outside the repository, with the major `.gitagent/foreman/SUBSTRATE.version.json` pins and at least that version, the same rule as the git hooks; it never runs a build inside the repository (`dist/`, `node_modules/.bin`), because an agent can write those, and refuses on stderr when no such `gantry` exists. The `sessionStart` hook resolves `gantry` the same way. Install the pinned version globally (`npm install -g @jeger-ai/opengantry@<pin>`); that is the default. Developing OpenGantry itself, `GANTRY_MCP_LOCAL_BUILD=1` in Cursor's environment runs the repository's `dist/` for the launcher and the `sessionStart` hook only; the git hooks ignore it, and their own `GANTRY_HOOK_LOCAL_BUILD` never belongs in Cursor's environment, because every agent inherits it. `.cursor/mcp.json` is byte-identical between the OpenGantry repository and every adopter; there is no exemption for it. Unix-like systems and WSL only.

## Plan with the Mission Architect

Start a prompt with `/gantry` to plan a mission in chat. Do not use `/plan`, which Cursor reserves for its own Plan Mode. The Mission Architect also activates when you ask to write or edit code and no mission is pinned.

Legislation is two steps, so it stays safe even when Cursor auto-runs every tool ("Yolo mode"):

1. `gxt_propose_contract`: propose the scope.
2. `gxt_interrogate`: one gap question at a time, answered in chat, until it returns `clear`.
3. `gxt_draft_legislation` with the approved contract. The server recomputes the gaps before it issues a draft token.
4. You approve in chat.
5. `gxt_execute_legislation` writes the mission file.
6. You make the Planner `git commit`.
7. `gxt_check_signature`, then `gxt_pin_mission`.

`gxt_draft_legislation` refuses until the interrogation is complete (details in `GANTRY_LAST_ERROR_FILE`). The draft and execute pair is the governance gate, not Cursor's per-tool approval setting. All MCP tools: [MCP tools](../reference/mcp-tools.md).

## Session bootstrap

```bash
gantry mission pin .gitagent/missions/MSN-0001.<slug>.yaml   # once per feature
source scripts/gxt-runtime-env.sh .gitagent/missions/MSN-0001.<slug>.yaml   # integrated terminal; name the mission, or an earlier one stays loaded
```

Headless runs go through the process boundary:

```bash
gantry runtime exec --mission .gitagent/missions/MSN-0001.<slug>.yaml -- cursor agent "<task>"
```

## How strongly it holds

Agent edits are advisory. Legislation goes through the MCP two-step gate, the shell hook is the fallback for raw `gantry legislate` and writes to governance paths, and `runtime exec` is the boundary for headless CLI or SDK runs ([Enforcement boundary](../concepts/enforcement-boundary.md)).

## Upgrades

After updating `@jeger-ai/opengantry`, `gantry upgrade plan --stage` stages the substrate upgrade and drafts its mission, and `gantry upgrade apply` applies it after the Planner commit ([Install](../start/install.md#upgrade-the-substrate)). Reload MCP afterwards.

## Gotchas

- Reload MCP (**Settings → MCP**) after changing `mcp.json`, the launcher, or the package.
- Restart Cursor if hooks do not load (**Output → Hooks**).
- Pin a mission before Agent work.
