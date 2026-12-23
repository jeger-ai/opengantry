---
id: ADR-0023
title: Optional Planner stamp commit signing
status: ACTIVE
match_terms:
  - planner
  - signature
  - gpg
  - signing
  - stamp
---

## Context

Issue #37 requested hardening Planner legislation stamps (`[MSN-XXXX]` commits). Today git-proof checks Planner allowlist email + mission file touch only ([`src/cli/lib/git-proof.ts`](../../src/cli/lib/git-proof.ts)).

## Decision

- Add optional **`planner_signature`** tier in [`.gitagent/config.json`](../../.gitagent/config.json): `off` (default), `warn`, `require`.
- When `warn` or `require`, verify inspects the Planner stamp commit via `git log --format=%G?`; **`G` and `U` are good**, other statuses are unsigned. Amended by MSN-0502 (owner decision, 2026-12-23): `U` counts only when git names a signer (a GPG key of unknown validity); an SSH key that `PLANNER.signing.pub` does not list is unsigned. In CI that file is read from the base commit; while the base has none, the perimeter reads the one the pull request adds, so a first key can come in, but only when that file is the only protected one the pull request changes (amended by MSN-0510). The keys apply to each git call and never to the git config; in CI, a key that only the runner's git config trusts does not count.
- `require` fails verify with **`GXT_PLANNER_STAMP_UNSIGNED`**; `warn` emits a warning only.
- `gantry doctor` reports the configured tier and HEAD Planner stamp signature status when applicable.
- Default remains **`off`** so CI/Cloud adopters without a signing agent are unaffected.

## Consequences

- Repositories opting into `require` must enable `commit.gpgsign` (or SSH signing) for Planner legislation commits.
- Email allowlist git-proof remains the baseline; signing is an additive tier.
