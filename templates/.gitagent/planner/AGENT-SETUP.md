# Agent setup — bootstrap OpenGantry in this repo

**Harness-agnostic.** Any agent that can run shell commands can execute this flow when the user asks to set up, install, initialize, adopt, or onboard OpenGantry.

Humans may prefer `gantry init --tutorial` instead of this headless path.

## Preflight

- **cwd:** repository root (Git worktree root).
- **Node:** 24.15 or a later 24.x, or 26 and newer (`node -v`).
- **CLI:** `gantry --version` — if missing, install `@jeger-ai/opengantry` or use https://opengantry.ai/get-started/.

If `.gitagent/foreman/MANIFEST.yaml` exists:

1. Do **not** re-scaffold unless the user asks or `gantry init --force`.
2. Run `gantry doctor` and report results.
3. If hooks missing: `git config core.hooksPath .githooks` then re-run doctor.

## Pick harness keys for `gantry init --ides`

Ask which agent harness the user uses if unclear. Pass matching keys (comma-separated for multiple):

| Harness | `--ides` key | Typical context file |
| --- | --- | --- |
| Cursor | `cursor` | `.cursor/rules/`, `.cursor/hooks.json` |
| Claude Code | `claude-code` | `CLAUDE.md` |
| OpenAI Codex CLI | `codex-cli` | `.codex/config.toml`, `AGENTS.md` |
| OpenCode | `opencode` | `opencode.json` |
| JetBrains Junie | `junie` | `.junie/guidelines.md` |
| Google Antigravity | `antigravity` | `.agent/rules/gxt.md` |
| Cline | `cline` | `.clinerules/gxt.md` |
| Aider | `aider` | `.aider.conf.yml` |
| OpenHands | `openhands` | `.openhands/microagents/gxt.md` |

All supported keys in one init (heavy but universal):

```bash
gantry init --yes --ides cursor,claude-code,codex-cli,opencode,junie,antigravity,cline,aider,openhands
```

## Bootstrap (non-interactive)

From repo root — replace `--ides` with the user's harness(es):

```bash
gantry init --yes --ides <harness-keys>
git config core.hooksPath .githooks
gantry planner set "$(git config user.email)"
gantry doctor
```

Agent sandboxes without CI: add `--no-ci`.

## Optional: first mission graph

```bash
gantry init --tutorial
```

Or:

follow https://opengantry.ai/docs/start/first-mission/ step by step. `gantry legislate` stops at a question about the gate: put it to the user and record **their** answer, never one of your own. The Planner commits the mission YAML as `[MSN-0001]` before any work.

## Verify setup

```bash
gantry doctor --json    # must exit 0
```

Harness-specific checks (after init):

| Harness | Additional check |
| --- | --- |
| Cursor | `.cursor/mcp.json` present; after a reload, Cursor lists the `gxt_*` tools |
| Claude Code | `scripts/gxt-shell-agent.sh` exists; `claude --version` |
| Codex CLI | `.codex/config.toml` present |
| Aider | `.aider.conf.yml` lists `AGENTS.md` |

Tell the user:

- Per-tool recipes: `docs/INTEGRATIONS.md`
- Pin before work: `gantry mission pin .gitagent/missions/<file>.yaml`
- Session env: `source scripts/gxt-runtime-env.sh`
- Human walkthrough: https://opengantry.ai/get-started/

## Do not

- Edit `.gitagent/foreman/MANIFEST.yaml` or `.gitagent/planner/RULES.md` without a substrate mission and Planner commit.
- Skip `gantry planner set`.
- Treat this file as GXT law — it is an onboarding helper; `gantry verify` remains authoritative.

Optional reviewer stamp (not a verify requirement):

```text
[SKILL-EXEC] skill_key=setup-opengantry tool=agent scope=repo-root
```
