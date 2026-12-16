# Changed goldens for 5.0

The changed-goldens ledger of the Effect migration (issue #400, spec v5.3 G3, ADR-0064). A golden in `golden/` may change only in the slice its row names here. A case tagged `invariant: true` in `cases.yaml` never changes, with or without a row. `scripts/conformance-ledger-check.mjs <base>` fails when the goldens a change modifies or deletes differ from the rows it adds. A new case's golden is not a change.

Each row records the case id, the slice, the exit code and output before and after, and the reason. A change to the harness (`run.test.mjs`, `build-fixtures.mjs`) needs a row whose case is `harness`, saying what changed; a case that was invariant at the base keeps its whole entry in `cases.yaml`. The argv-error cases (`argv.*`) are expected to move to exit 2 in S5.7 (invariant I8).

<!-- conformance-ledger:begin -->
| case | slice | before | after | reason |
|---|---|---|---|---|
| `harness` | S1.5 | the v3.9 harness | `bin:`, `stdin:` with commit tokens, `stderr_lines:`, `pin_version:`; fixtures `mission-branch`, `mission-branch-nolog`, `mission-branch-fail-gate`, `cage-config`; a check that every golden has a case | MSN-0416 pins the I1 to I4 invariants; no existing golden changed |
| `upgrade-plan.fresh-init` | 4.1.1 release | exit 0, `from_version` and `to_version` `4.1.0` | exit 0, both `4.1.1` | MSN-0436 sets the release version; nothing else changes |
| `verify.sarif.mission-pass` | 4.1.1 release | exit 0, the SARIF tool `version` `4.1.0` | exit 0, `4.1.1` | MSN-0436 sets the release version; nothing else changes |
<!-- conformance-ledger:end -->
