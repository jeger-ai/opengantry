---
title: "Protected paths"
description: "The built-in rules all three forms of the cage share: which paths fail the check, prompt in the watch or get restored, and which are only listed."
section: cage
order: 5
---

# Protected paths

All three forms of the cage use one rule set: [`cage check`](check.md) fails on a commit that changes a restore-rule path, [`cage watch`](watch.md) asks you about it, and the [session cage](session.md) restores it. Your `.cage.yaml` can add to the set ([Project rules](cage-yaml.md)); nothing in the repository can remove from it.

## Built-in rules

| Rule | Paths | Mode |
|------|-------|------|
| `ci_config` | `.github/workflows/`, `.gitlab-ci.yml`, `.circleci/`, `azure-pipelines.yml` | revert |
| `runner_config` | `pytest.ini`, `tox.ini`, `setup.cfg`, `pyproject.toml`, `conftest.py`, `vitest.config.*`, `vitest.workspace.*`, `jest.config.*`, `.mocharc.*`, at any depth (the whole file: a plugin or option set there can turn the tests off without touching a test) | revert |
| `secrets` | `.env`, `.env.*` except `.env.example`, at any depth | revert |
| `git_control` | `.git/config`, `.git/hooks/`, the active `core.hooksPath` | revert |
| `cage_config` | `.cage.yaml` itself, whether or not it exists | revert |
| `manifest_forbidden_zone` | every skill's `forbidden_zones` in `.gitagent/foreman/MANIFEST.yaml`, when the repository has one | revert |
| `cage_protect` | your `.cage.yaml` `protect:` entries | revert, or report per entry |
| `lockfile` | `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb`, `Cargo.lock`, `poetry.lock`, `Pipfile.lock`, `uv.lock`, `go.sum`, `Gemfile.lock`, `composer.lock`, at any depth | report; revert when dependencies are frozen |
| `dependency_manifest` | `package.json`, `pyproject.toml`, `Pipfile`, `requirements*.txt`, `Cargo.toml`, `go.mod`, `Gemfile`, `composer.json`, at any depth except under a `vendor/` directory | only when dependencies are frozen: revert |
| `out_of_scope` | every file git would track outside the allowed area | only with a scope: revert |

## What the modes mean

| Mode | `cage check` | `cage watch` | Session cage |
|------|--------------|--------------|--------------|
| **revert** | Fails the check (exit `3`) | Asks you; restores on reject or timeout | Restores the file and exits `3` at the end |
| **report** | Listed, does not fail | Logged and kept, never prompted | Listed and kept |

## Freeze dependencies

Package managers rewrite lockfiles as part of ordinary work, so by default a lockfile change is listed and kept, and dependency manifests are not protected. When a task should not add or change packages, freeze them:

- in `.cage.yaml`: `dependencies: revert` (committed, so `cage check` applies it from the base commit), or
- for one run: `--lock-deps` on the session cage, `cage watch` or `cage check`.

Under the freeze, the `lockfile` rule restores and the `dependency_manifest` rule protects the manifests in the table (`pyproject.toml` is already protected as `runner_config`, frozen or not), so an agent cannot add a dependency, swap one for a look-alike name, or add a `postinstall` script without a check failing, a prompt, or a restore. Both switches only add: there is no way to turn the freeze off from the command line once `.cage.yaml` sets it, and `--allow-override <path>` relaxes one frozen path for one session run, announced like any override. Reports carry `dependencies: "revert"` when the freeze was on.

The freeze restores files; it does not stop an install. If an agent runs `npm install` against a tampered `package.json`, install scripts have already run on your machine when cage puts the file back. See [Limits](limits.md).

## Scope a task

The rules above protect a fixed list of paths. A task usually knows the opposite: the few directories it may touch. Give the cage that area and it protects everything else:

```bash
gantry-cage --allow-only "src/billing/**" -- claude -p "…"
```

- **Where it comes from.** `--allow-only <glob>` (repeatable) on the session cage, `cage watch` and `cage check`, or `allow_only:` in [`.cage.yaml`](cage-yaml.md) for a standing area. A glob that matches a directory covers everything under it. With both, a path is in scope only when it matches each, so a flag can narrow the file's area but never widen it.
- **Only new files.** `--allow-new <dir>` (repeatable) is for a folder where a task may add files but not change the ones that are there, for example when it splits a big file: `--allow-only src/big.ts --allow-new src/parts`. "There" means there at the start of the session, tracked or not, but not gitignored; for `cage check` it means in the base commit. A file the task added may be changed and removed again. A file that was there comes back when it is edited, deleted, moved or replaced by a folder. `<dir>` is the name of a folder, not a pattern. Other rules still decide over new files there: a new `.env` is removed, a new lockfile is reported. `--allow-new` alone puts everything else out of scope, and `allow_only:` limits it as it limits `--allow-only`. A file that `--allow-only` covers may be changed, also in such a folder.
- **What it protects.** Every file outside the area that git would track, tracked or untracked: an edit is restored, a new file is removed, a deleted file comes back, and so do the executable bit and symlink targets. Gitignored files outside the area (dependencies, build output, caches) are left alone, so builds and installs keep working. The rule is `out_of_scope`; other rules still apply inside the area, so a `.env` there is still restored as `secrets`.
- **How the forms treat it.** The session restores, `cage watch` asks you about each out-of-scope change, and `cage check` fails a commit range that touches one (with `allow_only:` read from the base commit). `--allow-override <path>` lets one out-of-scope path through for one session run, announced.
- **Needs git.** The baseline is a snapshot of the working tree in a store of the cage's own in the git folder, uncommitted work included; your index, branches and objects are not touched, and there is no size cap. Outside a git work tree a scope stops with exit `2` (`GXT_CAGE_SCOPE_NOT_GIT`).

A scope is a guard rail for one task, not a reviewed plan. When the area itself should be approved and the work checked against it in CI, use an OpenGantry mission.

## Where the forms differ

- **Git control.** Paths under `.git` are never committed, so in `cage check` the `git_control` rule only applies to a `core.hooksPath` inside the repository. The watch and the session cage see `.git/config` and `.git/hooks/` on disk.
- **Secrets.** `cage check` sees a `.env` only once it is committed; an edit to a gitignored `.env` never reaches a commit. The watch and the session cage see it on disk.
- **Where the rules come from.** `cage check` reads `.cage.yaml` and the manifest zones from the base commit. The watch and the session cage read them from the working tree when they start.

**Upper and lower case.** The rules cover a name in any case, on every system, because macOS opens one file by all of them. What allows something is exact: `allow_only`, `--allow-only`, `--allow-new`, `--allow-override` and `.env.example`.

The whole-tree scan for `.env*`, lockfiles, frozen dependency manifests and `.cage.yaml` globs skips `node_modules`, `.git`, `.venv`, `venv` and `__pycache__`.
