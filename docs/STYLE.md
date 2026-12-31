---
title: "Docs style contract"
description: "Rules every page under docs/ follows. scripts/assert-docs-structure.mjs enforces the checkable ones on every validate run."
publish: false
---

# Docs style contract

`docs/` is the source for the documentation section of [opengantry.ai](https://opengantry.ai). The site builds its navigation from frontmatter, so pages carry content, not navigation. `scripts/assert-docs-structure.mjs` checks the rules marked **(gate)** on every `npm run validate`; the rest are review criteria.

## Layout

| Folder | Audience | Holds |
|--------|----------|-------|
| `cage/` | Anyone running an agent today | `gantry cage` / `gantry-cage`: quickstart, protected paths, `.cage.yaml`, report and exit codes, limits |
| `start/` | New OpenGantry adopters | Install, first mission, how the mission graph works |
| `guides/` | Adopters doing one task | One agent, CI, a domain, regulated teams, org control plane, troubleshooting |
| `concepts/` | Anyone who wants the model | Missions, scope, perimeters, verify, trace evidence, enforcement boundary, when to adopt |
| `reference/` | Lookup | MCP tools, session variables, metrics and report, break-glass, experimental features, release notes |

Top-level files: `index.md` (docs landing), `MANIFESTO.md` (`section: about`) and `SECURITY.md` (`section: reference`) are published. `DEVELOPMENT.md`, `ARCHITECTURE.md`, `ADR-EPHEMERAL-VIRTUALIZATION.md`, `CHANGELOG.md` and this file are repository docs with `publish: false`. The remaining upper-case files are moved pages (below). New pages go in a folder, with a lower-case hyphenated file name.

## Frontmatter (gate)

Every file under `docs/` except `archive/` starts with:

```yaml
---
title: "Protected paths"
description: "One or two sentences, at most 160 characters, used for search and link previews."
section: cage        # overview | cage | start | guides | concepts | reference | about
order: 2             # position in the sidebar section
---
```

A page in a folder uses that folder as its `section`. A page that is not published sets `publish: false` instead of `section` and `order`. The page title comes from `title`; the body may repeat it as its `#` heading for GitHub readers.

## One page, one job

- A published page holds at most **1,500 words**, not counting frontmatter and fenced code (2,500 words for the cumulative release notes) **(gate)**. Split a page that grows past that; do not trim facts to fit.
- Lead with what the reader can do. Put the reasoning after the steps, not before.
- Keep paragraphs short. Use a table when the reader compares rows, a list when order or grouping matters, and prose otherwise.
- State current behaviour without version tags. Version history lives in `reference/release-notes.md` and `CHANGELOG.md`.

## No navigation inside pages (gate)

The site sidebar and page footer handle navigation. A published page has none of:

- `Product home:` or `All docs:` lines
- `When to read` tables
- `**How:**` link chains, `See also:` or `Related docs:` lines

Link inline where a sentence needs it. A page may end with one short sentence that names the next step.

## References

- Published pages do not name missions (`MSN-NNNN`) outside code **(gate)**. Mission ids belong in commit history.
- An ADR may be named only on one trailing line that starts with `Design notes:` **(gate)**, as a link to the ADR on GitHub.
- Relative links from a published page stay inside `docs/` **(gate)**; link repository files outside `docs/` with a `https://github.com/jeger-ai/opengantry/...` URL, because the site renders only `docs/`.
- A published page never links to an unpublished one, moved pages included **(gate)**: link the new page, or the GitHub URL of a repository doc such as `CHANGELOG.md`.
- Every relative link and `#anchor` in `docs/`, `README.md`, `packages/opengantry-cage/README.md` and `examples/*/README.md` resolves **(gate)**. Anchors follow GitHub heading slugs.

## Cage pages stand alone

The cage is the first thing most readers run, and it needs no OpenGantry setup. Pages under `cage/` link only to other `cage/` pages plus at most one link into `start/` each **(gate)**, and never require missions, TMVC or the manifest to make sense. Manifest `forbidden_zones` are mentioned only as an extra protected source when a manifest exists.

## Moved pages (gate)

When a page is split or renamed, the old file stays at its path so links from released CLI hints, shipped templates, ADRs and old npm READMEs keep resolving on GitHub:

```yaml
---
title: "Adoption runbook (moved)"
description: "This page was split into the start and guides sections."
publish: false
moved_to:
  - start/install.md
  - start/first-mission.md
---
```

The body is at most 20 lines: one sentence and a table that maps the old sections to their new pages, with `<a id="old-heading-slug"></a>` anchors so old `#fragment` links still land on the right row. Every `moved_to` target must exist. The site turns `moved_to` into redirects.

## Effect conventions

Code under `src/cli/` and `packages/*/src/` is written with [Effect](https://effect.website) since 5.0 ([ADR-0064](../.gitagent/out-of-scope/ADR-0064-effect-migration.md)). It follows these rules; reviewers check them, and lint L1 enforces the error-channel ones.

- **Refusals are errors, bugs are defects.** An expected "no" fails with a refusal from `packages/core/src/refusal.ts`: `yield* refusal(GXT_ERROR.TRACE_MISSING, message, { hint, exitCode })`. It keeps today's `GXT_*` code, hint and exit code; a code that is not in `GXT_ERROR` yet is added there, with its family. Never `throw` inside an Effect, and never `Effect.die` a refusal.
- **Switch on `_tag` or `gxtCode`,** never on the message. `isRefusal(u)` tells a refusal from anything else.
- **Do not drop a refusal.** The combinators that can (the catch family, `ignore`, `option`, `orDie`, `mapError`, `retry`, `exit`, `run*Exit` and the rest of F12) fail lint L1, and so does any way of reaching them other than `Effect.<name>` (named imports from `effect/Effect`, aliases, copies, re-exports), and an `Effect.all`/`forEach` mode other than `"default"`. A use that is right carries `// eslint-disable-next-line no-restricted-syntax -- refusal-ok: <why the refusal is not lost>`; reviewers read every reason, and `scripts/effect-inventory.sh` counts them.
- **Services, not I/O.** Code reaches git, files and child processes only through the service tags (`GitService`, `FsService`, `ProcService`) and `Clock`. The files that still use `node:fs` are listed in `OWNER-NODE-FS`; a new one fails `gantry arch check`. A service is `XService`, its live layer `XLive`, its test layer `XTest` in `packages/*/src/testing/`.
- **Run Effects only at the edge.** `Effect.runPromise` and its variants appear at the entries, in the test kit `packages/core/src/testing/run-test.ts`, and where a callback of node (a signal, a socket) starts work with the services of the fiber that registered it. `src/cli/tests/no-sync-io.test.ts` names those files. There is no synchronous platform and no bridge: a caller of an Effect is an Effect.
- **Tests** run Effects with `await runTest(effect, layer?)`, over `PlatformLive` when they need the platform and over `PlatformFaulty` or `PlatformWith` (`packages/git/src/testing/platform-test.ts`) when a git call must fail, and assert refusals with `expectRefusal(effect, GXT_ERROR.X)` from `packages/core/src/testing/run-test.ts`, keeping their inputs and expected values.

## Facts

Docs describe what the code does. When a page names a flag, default, exit code or error code, it matches `src/cli/`. When behaviour changes, the mission that changes it updates the page in the same pull request.
