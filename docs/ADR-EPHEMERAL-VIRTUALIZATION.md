---
title: "ADR: Ephemeral state virtualization"
description: "Design record for the opt-in .gitagent/virtual/ scratch area used by KPI and file-matching gates."
publish: false
---

# ADR: Ephemeral State Virtualization

**Status:** Accepted; parked outside the CLI since 4.0 ([`examples/virtual-scratch/` at v4.1.1](https://github.com/jeger-ai/opengantry/tree/v4.1.1/examples/virtual-scratch))  
**Issue:** [#68](https://github.com/jeger-ai/opengantry/issues/68)

## Context

OpenGantry's verification engine is file-state native (trace quotes, run records, git-proof). Some integration checks need transient runtime outputs (API probes, migration dry-runs, memory snapshots) without rewriting the core engine.

## Decision

Introduce an **opt-in virtual scratch contract** at `.gitagent/virtual/` that maps ephemeral runtime blobs into the existing KPI/file-matching gate path. Virtual artifacts are **never** committed and **never** trusted without an explicit mission flag.

## Mandatory invariants (pre-implementation)

1. **Ignore before write:** `gantry init` must merge `.gitagent/virtual/` and `.gitagent/tmp/` into the target `.gitignore` via `templates/.gitignore.gxt` **before** any virtual snapshot is written.
2. **Sterile scratch:** virtual bytes are git-ignored forensic bulk — not TMVC law, not mission evidence.
3. **Crash-safe cleanup:** writers use per-flight subdirectories (`.gitagent/virtual/<flight-id>/`); successful verify passes purge their flight dir synchronously; `scavengeStaleVirtualFlights` bounds abnormal leftovers.
4. **Opt-in only:** missions declare virtual capture intent explicitly; verify does not silently create virtual state.

## Consequences

- Enables runtime-boundary KPI gates without a streaming rewrite.
- Requires Planner mission + ADR before substrate templates change beyond gitignore lines.
- Failure to enforce ignore rules would pollute `git diff` and trip TMVC path guards — mitigated by init catalog gitignore merge.

## References

- Runtime exec telemetry: `gantry runtime exec`
- Related backlog: [#68](https://github.com/jeger-ai/opengantry/issues/68)
