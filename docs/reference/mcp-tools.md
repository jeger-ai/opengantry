---
title: "MCP tools and kernel"
description: "Every gxt_* tool the OpenGantry MCP server exposes, and the @jeger-ai/opengantry/kernel exports for in-process callers."
section: reference
order: 1
---

# MCP tools and kernel

## MCP server

`gantry mcp serve` exposes the tools below to Cursor and other MCP clients. In Cursor, start it through `./scripts/mcp-launcher.sh` ([Cursor](../guides/cursor.md)).

The command that `gxt_verify` or `gxt_runtime_exec` runs is stopped when the client cancels the call, when the server gets SIGINT or SIGTERM, and when the client closes stdin. A script that pipes requests in keeps stdin open until these two have answered.

### Legislation

| Tool | Does |
|------|------|
| `gxt_propose_contract` | Proposes a mission contract from the intent and the repository, read-only and without an LLM |
| `gxt_interrogate` | Gap analysis: returns one `next_question` (`halt`) or `clear` with `interrogation_sha256` |
| `gxt_draft_legislation` | Previews mission law without writing; needs a complete interrogation, which the server recomputes; returns a `draft_token` |
| `gxt_execute_legislation` | Writes the mission with a valid `draft_token`, after explicit human approval in chat |
| `gxt_check_signature` | Checks that a Planner commit exists for a mission file |
| `gxt_pin_mission` | Pins the active mission for runtime env and Cursor's session-start hook |

### Execution and verification

| Tool | Does |
|------|------|
| `gxt_resolve_mission` | Resolves the active mission (explicit path, `GANTRY_MISSION`, `GANTRY_MISSION_FILE`, the `gantry mission pin` file, legacy `ACTIVE_MISSION` files) |
| `gxt_runtime_env` | Returns the `GANTRY_*` environment for a mission ([Session variables](session-variables.md)) |
| `gxt_runtime_exec` | Runs an executor command with the mission environment and forbidden-zone enforcement |
| `gxt_last_error` | Reads the machine-oriented remediation from `GANTRY_LAST_ERROR_FILE` |
| `gxt_admission_request` | Experimental (issue #356): sends one message to the session's admission broker (`GANTRY_BROKER_SOCKET`, set by the hidden `gantry admission launch`) and returns its answer; `unavailable` when no broker serves the session or the socket is not the one `broker.json` records. The answer is advisory: the broker journal is the authority |
| `gxt_verify` | Runs verify and returns the same payload as `gantry verify --json` ([Troubleshooting](../guides/troubleshooting.md#mcp-verify-payload)) |
| `gxt_doctor` | Read-only readiness check: manifest and skills sync, Planner identity, hooks, substrate version, law-file form |

The organization plane (`policy`, `ledger`, `deps`) and `upgrade` are CLI-only: they append ledger entries, fetch refs or rewrite managed files, which a human runs.

The cage has no MCP tool: `gantry cage check`, `gantry cage watch`, `gantry cage suggest` and the session cage are not exposed to agents through MCP.

## Kernel library

External runtimes such as workers, daemons and custom middleware can call OpenGantry in process instead of through the CLI:

```javascript
import { Effect, KernelLive, evaluateScope, isRefusal, verifyMissionEffect } from "@jeger-ai/opengantry/kernel";

const payload = await Effect.runPromise(verifyMissionEffect({ repoRoot, missionRelPath }).pipe(Effect.provide(KernelLive)));
```

| Export | Does |
|--------|------|
| `evaluateScope` | Checks one repository-relative path against the edit roots and forbidden zones of the mission's skill, narrowed by the mission's contract. It does not read the org policy: `gantry verify` can refuse more |
| `loadGovernanceBundleEffect` | An Effect: the manifest and one mission, for scope checks without a verify run |
| `verifyMissionEffect` | An Effect: runs the verify phases and gives the structured JSON payload. A failed verify is a payload with `status: "failed"`. The Effect fails only when the manifest or the mission cannot be loaded; `isRefusal(e)` is then true for a refusal with `gxtCode` and `exitCode`, for example `GXT_MANIFEST_INVALID` or `GXT_MISSION_SCHEMA_INVALID` for a file that does not parse |
| `KernelLive` | The services the Effects run over. Use it with the `Effect` this entry exports, not another copy |

Only two entry points resolve from the package: `.` (the CLI) and `./kernel`. Deep imports of `dist/` modules do not. A reference integration lives in [`examples/iii-integration/`](https://github.com/jeger-ai/opengantry/tree/main/examples/iii-integration).
