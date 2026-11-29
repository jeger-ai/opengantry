# Changed goldens for 5.0

The changed-goldens ledger of the Effect migration (issue #400, spec v5.3 G3, ADR-0064). A golden in `golden/` may change only in the slice its row names here. A case tagged `invariant: true` in `cases.yaml` never changes, with or without a row. `scripts/conformance-ledger-check.mjs <base>` fails when the goldens a change modifies or deletes differ from the rows it adds. A new case's golden is not a change.

Each row records the case id, the slice, the exit code and output before and after, and the reason. The argv-error cases (`argv.*`) are expected to move to exit 2 in S5.7 (invariant I8).

<!-- conformance-ledger:begin -->
| case | slice | before | after | reason |
|---|---|---|---|---|
<!-- conformance-ledger:end -->
