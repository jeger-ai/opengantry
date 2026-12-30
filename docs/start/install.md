---
title: "Install"
description: "Install the gantry CLI, scaffold the substrate with gantry init, set the Planner identity and check readiness with gantry doctor."
section: start
order: 2
---

# Install

OpenGantry needs Node.js 24.15 or a later 24.x, or Node.js 26 or newer, and a Git repository. It runs on Linux and macOS. Native Windows is not supported; use WSL2, which is Linux. We have not tested WSL2 itself.

```bash
npm install -g @jeger-ai/opengantry
# or, without installing: npx @jeger-ai/opengantry@5 <cmd>
```

## Scaffold your repository

The guided path sets the repository up and walks you through a first mission:

```bash
gantry init --tutorial
```

Or step by step:

```bash
gantry init
gantry planner set "$(git config user.email)"   # who may approve missions
gantry doctor                                   # read-only readiness check
```

For scripts and CI, `gantry init --yes` runs without prompts, and `gantry init --ides cursor,claude-code --no-ci` picks the tools to wire.

## What `gantry init` adds

| Path | Role |
|------|------|
| `.gitagent/` | Missions folder, `foreman/MANIFEST.yaml`, `planner/RULES.md` |
| `AGENTS.md` | Cross-tool entry point: read RULES and MANIFEST before acting |
| `.gitagent/ARCHITECTURE.pointer.yaml` and `docs/ARCHITECTURE.md` | Where agents find your code layout |
| `.githooks/` | Pre-commit and pre-push enforcement |
| IDE pointer files and runtime scripts | For the tools you selected ([Wire any agent](../guides/agents.md)) |
| `.gitagent/planner/AGENT-SETUP.md` | What an agent does when you ask it to set OpenGantry up |
| `docs/INTEGRATIONS.md` | Setup notes for humans, composed from the recipes for your tools |
| `.github/workflows/gxt-validate.yml` | Mission checks on pull requests (skipped with `--no-ci`) |

The manifest is written as `.gitagent/foreman/MANIFEST.yaml`. A repository set up by 3.x keeps working with its `MANIFEST.json`; `gantry migrate manifest` converts it (the YAML form is read first, both present and different is an error). The same holds for `.gitagent/config.yaml` (`gantry migrate config`) `.gitagent/ARCHITECTURE.pointer.yaml` (`gantry migrate architecture-pointer`) and `.gitagent/foreman/POLICY.pointer.yaml` (`gantry migrate policy-pointer`).

`gantry init` and `gantry upgrade apply` also add `EXECUTOR_LOG.md` to `.prettierignore`, because verify binds evidence to committed line numbers ([Trace evidence](../concepts/trace-evidence.md)).

## Planner identity

Only commits from a Planner email count as mission approval. The two files add up; when neither names anyone, the first of the other rows that does decides:

| Where | For |
|-------|-----|
| `.gitagent/foreman/PLANNER.allowlist` | **The team and CI.** One email per line, committed. Without it the pull request checks of a fresh clone know no Planner and fail |
| `.gitagent/foreman/PLANNER.allowlist.local` | You, on this machine. `gantry planner set <email>` writes it (it replaces the file), and Git ignores it |
| `git config gantry.plannerEmails` | A list in your git configuration |
| `GANTRY_PLANNER_EMAILS` (comma-separated) | A shell or a CI job |
| `git config --local user.email` | The fallback: the git identity set in this repository is the one Planner |

Because of the fallback, any commit made in such a clone, also an agent's, can approve a mission until one of the other sources names the Planners. A global identity does not count. In CI there is none, and verify fails with `PLANNER_IDENTITY_UNCONFIGURED`. `gantry planner show` prints the list and where it comes from. For CI, commit the team file together with the files `gantry init` wrote:

```bash
git config user.email >> .gitagent/foreman/PLANNER.allowlist
```

Later changes to it are changes to the law: in a pull request `gantry perimeter --ci` wants them, like changes to the manifest, `RULES.md` and `.gitagent/config.yaml`, in a commit signed by a Planner. An SSH signature counts when the key is in `.gitagent/foreman/PLANNER.signing.pub` on the base branch, one line per key:

```text
you@example.com ssh-ed25519 AAAA…
```

`gantry init` does not write this file.

**To change the key,** add the line of the new key in a commit signed with the old one and merge it. From then on both count; remove the old line later, in a commit signed with either. When the old key is lost or its line was wrong, no pull request can pass the signature check: let a second person compare the fingerprint of the new key (`ssh-keygen -lf <key>.pub`), and merge a pull request that changes nothing but this file with that check red.

## Land the setup first

The commit that adds OpenGantry cannot pass the pull request checks it brings: it has no mission, and nobody has approved the rules it is judged by. Read `forbidden_zones` in the manifest before that commit: the starter forbids `src/core/`, `src/auth/` and `src/db/schema/`, and every pull request that changes one of them then needs a mission. Remove what you do not want now; later it takes a mission and a signed commit. Put `PLANNER.allowlist` and, if your Planners sign with SSH, `PLANNER.signing.pub` into the same commit. Push it to the default branch, or merge its pull request once with the red checks of `gxt-validate.yml`; then make the checks required. From there on every mission comes in a pull request and passes them. A key file that comes later lands the same way, before the first change that needs a signature.

## Hooks

```bash
git config core.hooksPath .githooks
```

| Hook | Does |
|------|------|
| `post-checkout` | Creates `EXECUTOR_LOG.md` on a new branch when it is missing and a mission has trace rows, which quote it |
| `pre-commit` | `gantry hook pre-commit`: warns about staged files outside the pinned mission's scope (advisory; set `GANTRY_TMVC_GUARD_STRICT=1` or run `gantry hook install` to block). Skipped when no mission is pinned |
| `pre-push` | `gantry verify --pre-push` for mission files changed on the branch, so a mission is Planner-approved before it is handed off. Of a commit that is not checked out it checks nothing and says so |

The hooks run the `gantry` installed on your `PATH` outside the repository, never a build or package inside it (`dist/`, `node_modules/.bin`), because an agent can write those. That `gantry` must have the same major version as the one `.gitagent/foreman/SUBSTRATE.version.json` pins, which `gantry init` and `gantry upgrade apply` write, and be at least that version; otherwise the hook refuses before running it and names the version to install. One global install therefore serves every repository that pins its major. The Cursor MCP launcher (`scripts/mcp-launcher.sh`), the Cursor `sessionStart` hook and `scripts/gxt-runtime-env.sh` choose `gantry` by the same rule (their opt-in for a local build is `GANTRY_MCP_LOCAL_BUILD`, which the git hooks ignore). Source `scripts/gxt-runtime-env.sh` from bash only.

`gantry hook install` arms the tracked pre-commit hook in strict mode, so a commit with staged paths outside the pinned mission is rejected. The pinned mission's own file and its run record always pass. Pin a new mission before you commit its file (`gantry mission pin <file>`), or the hook judges it by the old one. `gantry hook uninstall` reverses it. The bypass is `git commit --no-verify`.

## Upgrade the substrate

Upgrades use only the installed package; nothing is fetched. Within a major version (here 5), update the global install first. A newer version of the same major satisfies the hooks' pin, so the commit in step 3 passes them:

1. Preview the file changes. This writes nothing:

   ```bash
   npm install -g @jeger-ai/opengantry@5
   gantry upgrade plan --json
   ```

2. Stage the managed files under `.gitagent/.upgrade-tmp/` and draft an upgrade mission in the 9000–9099 band:

   ```bash
   gantry upgrade plan --stage
   ```

3. Review the staged diff, then Planner-commit the mission YAML only (the staging directory is gitignored). The plan prints the mission's real name; it takes the first free id from 9000 on:

   ```bash
   git add .gitagent/missions/MSN-9000.upgrade-vX.Y.Z.yaml
   git commit -m "[MSN-9000] approve substrate upgrade to vX.Y.Z"
   ```

4. Apply, commit and record. The record is what the pull request check asks for:

   ```bash
   gantry upgrade apply --mission .gitagent/missions/MSN-9000.upgrade-vX.Y.Z.yaml
   git add -A && git commit -m "[MSN-9000] apply substrate upgrade to vX.Y.Z"
   gantry verify --mission .gitagent/missions/MSN-9000.upgrade-vX.Y.Z.yaml --record
   git add .gitagent/runs/MSN-9000.json && git commit -m "[MSN-9000] Run record"
   ```

**To a new major version,** keep the global install on the pinned major until the pin moves: the hooks refuse another major, and they run on the commit in step 3. Run the upgrade itself with the new major through `npx`, then switch the global install. The commands, and what changes for your scripts, CI and library code: [Upgrade from 4.x to 5](../guides/upgrade-5.md). If `apply` is interrupted, or fails before it has written the pin, run the same command again. It writes the pin last and keeps the staged files until then.

The global install serves every repository on your machine. Once it is 5.x, the hooks of any other repository still pinned to 4.x refuse (another major) until that repository is upgraded too. Upgrade those repositories in the same sitting, or give the ones you cannot upgrade yet their own install that comes first on `PATH` in that repository (for example a per-repository directory added by direnv), outside the checkout so the hooks accept it.

`gantry doctor` compares `.gitagent/foreman/SUBSTRATE.version.json` with the version bundled in your installed CLI and warns (exit 0) when the substrate is behind. Security fixes ship only for the latest 5.x release ([Security policy](../SECURITY.md)).

Next: [Your first mission](first-mission.md).
