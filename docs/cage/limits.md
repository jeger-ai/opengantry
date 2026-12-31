---
title: "Limits"
description: "What the cage does not do: check sees committed history only, watch lets a change stand until you decide, the session cage restores, none sees reads."
section: cage
order: 8
---

# Limits

Every form of the cage prints its limits in its report. Read them before you rely on one.

## `cage check` sees committed history only

- Uncommitted and untracked work is not seen. An edit to a gitignored `.env` or to anything under `.git` never reaches a commit, so it never shows up. A `.env` is seen only once it is committed.
- Paths under `.git` are never committed, so the git control rule applies only to a `core.hooksPath` inside the repository.
- It cannot undo tampering during a session. An agent that edits `.git/hooks` can skip a local pre-push check; CI is where the check cannot be skipped.
- It says which protected paths changed, not who changed them or why. A legitimate change fails it too, and a human decides.

## `cage watch` lets a change stand until you decide

- A change is live while its decision is pending, for up to the decision timeout (default 20 seconds).
- There is no halt and no push guard, because the watch does not know which process wrote a file.
- Answers come only from the watch terminal, but a scriptable terminal (tmux or screen `send-keys`, or a terminal app an agent can automate) can have keystrokes injected. Run it in a plain terminal window.
- Any process of your user can stop the watch; the journal makes the next run restore the last accepted state.
- A change made before the watch starts is part of its baseline, so start it before the agent.

## The session cage restores; it does not block

- A change to a protected file can be committed or used in the gap before the next check, about one second by default. The halt ends a session after the fact; it does not prevent the write.
- **Do not pull, merge, rebase or switch branches inside a session.** The cage takes the new version of a protected file for an edit and puts the old one back, so the next `git commit -a` would undo the change that came in. Update the branch first, then start the cage. When it happened, the end of the session names the files and the commands: `git log` shows who changed them, `git checkout HEAD -- <files>` takes them, `rm` removes those your team deleted. The cage does not take them by itself, because an agent can commit its own edit and even write `refs/remotes/origin/main`, so nothing in the repository proves where a commit came from. A push of such a commit from inside the session is refused, and `cage check` finds it in CI. `cage watch` asks you for each file instead; a host-managed session names nothing.
- The push guard judges the commits a push brings, and what a forced push takes away from the commit the remote has. When that commit is not in your clone, it sees only the commits you have not pushed yet: fetch first. It only covers `git push` run inside the session, and `git push --no-verify` skips it.
- The session cage restores the working tree, not commits or a remote. A refused or committed change stays in local history; `cage check` in CI is what catches it there.
- With `--no-watch`, writes are detected only after the command exits, and background processes that outlive the command can still write after that check.
- A background process that outlives the command can still write after the last check, also with the watch on.
- A protected link is restored as a link. The file it points to is protected only if a rule names that file: with `.git/hooks/pre-commit` linked to `scripts/pre-commit`, protect `scripts/pre-commit` in `.cage.yaml`.
- The cage restores nothing through a link that leads out of the repository. When a protected folder is replaced by such a link, or was one from the start, the change is reported as `revert_failed` (`ELOOP`), and you put it back. The cage keeps the old content until then ([where](report.md#interrupted-sessions)).
- When a folder takes the place of a protected file, the cage removes the folder and restores the file. If something is in the folder that the cage does not judge, for example a file that git ignores, it deletes none of that: the change is reported as `revert_failed` (`ENOTEMPTY`), and you move the folder away and start the cage again.
- The git folders of submodules (`.git/modules/`) are not protected, and a scope does not look into submodules or other nested repositories.
- The halt and signals reach the children of the command through `ps`, or `/proc` on Linux where `ps` is missing. When neither works, the cage says so at the start: a child can then outlive the session. A child that detached itself from the command is not found.
- After `kill -9` on the cage, the tampered files and the agent's processes stay as they are until the next session in that repository cleans them up ([Session report](report.md#interrupted-sessions)).

## No form sees everything

- Reads are not detected by the cage. For Claude Code and Cursor, the [read guard](read-guard.md) refuses tool calls that would read `.env`, git credentials, SSH keys and cloud credentials; for other agents, deny those reads in the agent tool's permissions.
- Network and API side effects are not detected.
- Writes outside the protected set, and outside the repository, are not checked.
- A backslash in a file name counts as a slash, in the cage, in missions and in CI: a file `src\x.ts` in the repository's root is judged as if it were in `src/`.
- Commands are not blocked. With dependencies frozen, an install the agent runs still executes its install scripts (`postinstall`, build scripts) before the cage restores `package.json` or the lockfile; the freeze keeps the dependency out of the working tree, commits and pull requests, not off your machine. Use your package manager's own controls, such as `ignore-scripts` or a frozen install like `npm ci`, or deny install commands in your agent tool's permissions.

## A scope guards one area, nothing more

- While git cannot list the working tree, for example because of a file it may not read, only the rule-held files (`.env`, CI configs, git hooks) are restored. The cage says so once, and the session ends with exit `2`.
- Files are restored as git checks them out: with `core.autocrlf` or a clean filter, line endings or filtered content can differ from what was on disk. Git knows of the file mode only whether a file is executable: when a scope restores a file, others can read it only if they can at that moment (a deleted file comes back with the mode Git gives it), and whoever may read an executable file may also run it. A change of the other mode bits is not seen. Files a rule holds, such as `.env`, get back the full mode they had.
- Gitignored files are outside its view. Changing the root `.gitignore` is itself an out-of-scope change and is restored, after which the file it hid is caught, but a file hidden through `.git/info/exclude` or a global excludes file is not.
- The baseline and what later checks add lie in the cage's own store in the git folder (`gantry-cage-journal/objects`), not in the repository's. It goes at the end of the session, or with the next one after `kill -9`. Until then it can take the size of your uncommitted files and about 256 MB more.
- It is not a mission: nobody approved the area, imports are not checked, and nothing records evidence for a reviewer.

## Platforms

The session cage is tested in CI on Linux with every change, and on macOS at night, when GitHub has a free Mac; a night without one tests nothing, and the run says so. It resolves its root to the real path first, so a root reached through a symlink, such as a macOS temp directory behind `/var` → `/private/var`, keeps the git control rules on `.git/config`, `.git/hooks` and the active `core.hooksPath`.

Native Windows is not supported for any command: nothing is tested there, and every program says so when it starts. Use WSL2, which is Linux; we have not tested WSL2 itself. What we know from the code:

- **`gantry verify --contract`** runs your check commands with `sh`, which Windows does not have by itself.
- **Mission gates** run in `cmd.exe`, where the same command can mean something else.
- **The session cage** lists no descendants, so it cannot reach processes that outlive the command or kill orphans left by a `kill -9` on the cage; a command still running at the end of the grace period gets `taskkill /T`. The `sh` push guard is untested there.

## When you need more

The cage protects a fixed set of paths, or with a scope everything outside one area. Missions add an area approved before work starts, forbidden zones that fail in CI, and evidence a reviewer can check. A change outside a mission's allowed paths is at most a warning. To fail it, keep `--allow-only`, or run `gantry verify --contract --base <ref>` with a `verify.yaml` that sets `allowed_paths` as a check of its own.
