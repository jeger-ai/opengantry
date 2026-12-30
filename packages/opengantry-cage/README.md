# @jeger-ai/opengantry-cage

Zero-config session cage for AI coding agents, for agent runs your scripts start non-interactively. Start the command inside it:

```bash
npx @jeger-ai/opengantry-cage@5 -- claude
# installed (npm install -g @jeger-ai/opengantry-cage): gantry-cage -- claude
```

The command is `gantry-cage`. Releases up to 3.8.2 of this package named it `opengantry-cage`; the full package `@jeger-ai/opengantry` still accepts that name as an alias.

**Coming from 4.x:** put `--` before the command, and do not stay on 4.x with `--allow-only` or `allow_only:`. There the cage can delete your ignored files, such as a local database or `*.key`, after an agent edits `.gitignore`. Without a scope, 4.x can still delete a protected file it could not read at the start, and overwrite your later edits after a killed session. Version 5 removes a file only when it knows the file is new. Until you upgrade, keep a backup ([upgrade guide](https://github.com/jeger-ai/opengantry/blob/main/docs/guides/upgrade-5.md)).

While the session runs, the cage checks about once a second and restores changes to CI configs, `.env` / `.env.*`, `.git/config`, `.git/hooks/`, test-runner config (`pyproject.toml`, `conftest.py`, `pytest.ini`, `vitest.config.*`, `jest.config.*` and others, files that can switch tests off; test scripts in `package.json` are not covered), your GXT manifest `forbidden_zones` and `.cage.yaml` `protect:` entries from an in-memory snapshot. Lockfile changes are listed but kept. A `git push` from inside the session is refused when the outgoing commits touch those paths. When you quit, the cage prints one report and exits `3` if anything was restored (otherwise the agent's own exit code).

To have every change to a protected file (a gitignored `.env`, `.git/hooks`) put to you for accept or reject while any agent works, run `gantry cage watch` from the full package in its own terminal. To check what any agent committed, in CI or before you push, use `gantry cage check --base <ref>` from the full package: it covers agents that cannot be wrapped (IDE, desktop, cloud) and needs no per-session step (`npx -p @jeger-ai/opengantry@5 gantry cage check --base origin/main`; [ADR-0050](https://github.com/jeger-ai/opengantry/blob/main/.gitagent/out-of-scope/ADR-0050-cage-diff-check.md)).

This is the same session `gantry cage` that ships in [`@jeger-ai/opengantry`](https://www.npmjs.com/package/@jeger-ai/opengantry), built from the same sources as a slim standalone package: no runtime dependencies, no native modules, no install scripts. Use the full package for missions, `gantry verify`, MCP and everything else.

The same bin is a read guard for Claude Code and Cursor: registered as their hook, `gantry-cage read-guard` refuses tool calls that would read `.env` files, git credentials, SSH keys or cloud credentials, so they stay out of the model's context ([read guard](https://opengantry.ai/docs/cage/read-guard/)).

Platforms: Linux and macOS, both tested in CI. Native Windows is not supported: there the cage cannot reliably stop every process the agent started. Use WSL2, which is Linux; we have not tested WSL2 itself.

Options: `--json`, `--report-only`, `--no-watch`, `--watch-interval-ms <n>`, `--max-file-bytes <n>`, `--contest-limit <n>`, `--allow-override <path>`, `--lock-deps` (freeze lockfiles and dependency manifests such as `package.json` for this run; `.cage.yaml` `dependencies: revert` does the same for every run), `--allow-only <glob>` (scope: restore every file git would track outside the glob; repeatable; `.cage.yaml` `allow_only:` for a standing area). `cage suggest` (proposing `.cage.yaml` rules) lives in the full package: `npx -p @jeger-ai/opengantry@5 gantry cage suggest --write`.

Docs: [the cage](https://opengantry.ai/docs/cage/) · [session cage](https://opengantry.ai/docs/cage/session/) · [check commits](https://opengantry.ai/docs/cage/check/) · [watch files](https://opengantry.ai/docs/cage/watch/) · [`.cage.yaml`](https://opengantry.ai/docs/cage/cage-yaml/) · [report and exit codes](https://opengantry.ai/docs/cage/report/) · [limits](https://opengantry.ai/docs/cage/limits/) · trust model [ADR-0048](https://github.com/jeger-ai/opengantry/blob/main/.gitagent/out-of-scope/ADR-0048-cage-trust-model.md).

License: Apache-2.0. `dist/THIRD-PARTY-NOTICES.txt` holds the licenses of the packages the bundle inlines (`effect`, `@effect/platform-node-shared`, `yaml`).

The full package has the same command. Before you install `@jeger-ai/opengantry` globally, run `npm uninstall -g @jeger-ai/opengantry-cage`.
