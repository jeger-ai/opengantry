---
id: ADR-0065
title: Test evidence — the factory verifier judges the runner's normalized test counts, and runs nothing itself
status: ACTIVE
match_terms:
  - test evidence
  - test report
  - testGates
  - baseEvidence
  - test count
  - gate_no_tests
  - test_count_drop
  - runner config
---

# ADR-0065: Test evidence — the factory verifier judges the runner's normalized test counts, and runs nothing itself

**Status: ACTIVE** (issue [#400](https://github.com/jeger-ai/opengantry/issues/400), spec v5.4 C2, signed by the owner on 2026-12-15, decision 4; recorded in MSN-0442, slice S2.8c).

## Context

The #435 review showed that a test suite can be switched off without touching a test file: a plugin loaded through `addopts`, `pytest_plugins` or `conftest.py` can no-op `runtest` or force exit 0, and a runner that collects nothing still exits 0 when its config says so. The factory verifier (`verifyFactoryCandidate`, [factory acceptance](../../docs/reference/factory-acceptance.md)) accepted a gate on `passed: true` alone. ADR-0058 judges test files statically (assertions, skip and focus markers) for `verify --contract`; nothing judged what a run actually executed.

## Decision

1. **The runner reports counts; OpenGantry parses no test output.** An evidence row may carry `report: { collected, executed, passed, failed, skipped }`, non-negative integers with `executed = passed + failed` and `collected >= executed + skipped`. CI or Hangar normalizes JUnit XML or the runner's own summary into it. Core adds no XML dependency (spec v5.4 decision 3; core imports only `effect` and `yaml`). A report that breaks the two equations is invalid input.
2. **The authorization names the test gates.** `authorization.testGates`, a subset of `gates`, names the gates whose evidence must carry a report. A test gate without one is `gate_unsatisfied`. So is one whose report counts failed tests, whatever `passed` says (amended by MSN-0503). Other gates keep `passed` alone, and an input without `testGates` is judged exactly as before.
3. **Rule R1, nothing ran:** a test gate whose report has `executed === 0` reports `gate_no_tests`.
4. **Rule R2, the count ratchet:**
   - `baseEvidence` carries each test gate's report at `policy.base`, from the same trusted runner; a row counts only when its `candidate` is `policy.base`.
   - A test gate without exactly one such row reports `test_count_unknown`. It fails closed; it is never skipped.
   - A candidate whose `executed` is below the base's reports `test_count_drop`, unless `amendments` holds a `testCount` amendment (`{ kind: "testCount", record, approver, gate, floor }`) for this job's record and gate, naming the approver, with `floor` at or below the candidate's count.
5. **Each new finding makes the candidate ineligible**, as every factory finding does; a human decides.
6. **Out of scope** (spec v5.4 C3, rejected for 5.0): running the suite on the base revision, and mutation testing. Both need workspace manipulation and language toolchains; they stay in CI or Hangar, and OpenGantry judges the artifacts they produce.

## Consequences

- `verifyInput` and `VerifyInput` gain optional fields (`report`, `testGates`, `baseEvidence`, the `testCount` amendment). Existing inputs decode and are judged as before (A2.20). `api-surface.5.0.txt` holds the new signatures; the conformance ledger records conformance goldens only, so this record and the CHANGELOG carry the change.
- A literal amendment row still reports its problems at its fields: core's `taggedUnion` takes one member without the tag (the literal amendment) for values without `kind`, so the issue paths frozen in S2.8 hold.
- A runner that lies about its counts is outside this check, as a runner that lies about `passed` always was: the evidence comes from a trusted runner, the input from a trusted controller.
- Known gap (spec v5.4 decision 2): `package.json`'s `scripts.test` and `jest` keys can switch tests off and are not runner config under C1 (S2.8d); R2 is the backstop.
- Runner config itself (C1: `RUNNER_CONFIG`, `runner_config`) is S2.8d, the cage rule S4.6, the template `path_risks` S6.5.
