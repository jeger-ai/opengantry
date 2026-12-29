---
title: "CI exporters and run record export"
description: "Run gantry verify in CI: SARIF for GitHub Code Scanning, JUnit for GitLab, the pull request mission check, and run record export to a control plane."
section: guides
order: 6
---

# CI exporters and run record export

`gantry verify` can print a machine document for CI. Human logs stay off that stream.

| Flag | Stdout |
|------|--------|
| `--format text` | Human report (default) |
| `--format json`, `--json` | The verify JSON envelope |
| `--format sarif` | SARIF 2.1.0 |
| `--format junit` | JUnit XML (`testsuite` named `gantry-verify`) |

With `json`, `sarif` or `junit`, diagnostics (`gantry verify:` lines) go to **stderr** and the document is the only **stdout** payload. Redirect stdout only; do not pipe stderr into the SARIF or JUnit file. The exit code is still the verify result: `0` pass, `1` fail. These formats cannot be combined with `--fix`, and one run prints one document: with several changed missions, `--changed-missions` refuses them, so run `--mission <file>` for each. `--format sarif` and `junit` win over `--json`.

The same formats work for a contract without missions: `gantry verify --contract … --format sarif` or `--format junit` (`testsuite` named `gantry-verify-contract`); the rule ids are listed in [Verify a change without missions](verify-contract.md#in-ci).

## Exit codes differ by host

GitHub Code Scanning and GitLab test reports treat a failing `gantry verify` differently.

**GitHub Actions (SARIF).** `if: always()` on the upload step is not enough: exit code 1 still fails the job, so the pull request shows both a red check and a Code Scanning alert. Set `continue-on-error: true` on the verify step and `if: always()` on `github/codeql-action/upload-sarif`. Code Scanning is then the failure indicator.

**GitLab CI (JUnit).** Do not swallow the exit code: no `allow_failure`, no `continue-on-error` equivalent. `artifacts:reports:junit` parses the XML into pipeline test status, and `when: always` keeps the report when verify exits non-zero.

## GitHub Actions: Code Scanning

`security-events: write` is required for the upload. `fetch-depth: 0` gives verify the history it needs for the Planner commit check.

```yaml
name: gantry-code-scanning
on:
  pull_request:
permissions:
  contents: read
  security-events: write
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - run: npm install -g @jeger-ai/opengantry
      - name: Verify (SARIF on stdout)
        continue-on-error: true
        run: gantry verify --mission .gitagent/missions/MSN-NNNN.<slug>.yaml --base-ref "origin/${{ github.base_ref }}" --format sarif > gantry.sarif
      - name: Upload SARIF
        if: always()
        uses: github/codeql-action/upload-sarif@v3
        with:
          sarif_file: gantry.sarif
          category: gantry-verify
```

The redirect writes stdout to `gantry.sarif`; stderr stays in the Actions log.

## GitLab CI: JUnit

```yaml
gantry-verify:
  image: node:24
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
  variables:
    GIT_DEPTH: 0
  script:
    - npm install -g @jeger-ai/opengantry
    - gantry verify --mission .gitagent/missions/MSN-NNNN.<slug>.yaml --base-ref "$CI_MERGE_REQUEST_DIFF_BASE_SHA" --format junit > gantry-junit.xml
  artifacts:
    when: always
    reports:
      junit: gantry-junit.xml
```

## The pull request mission check

`gantry init` adds `.github/workflows/gxt-validate.yml` unless you pass `--no-ci`. Commit `.gitagent/foreman/PLANNER.allowlist` with it: CI does not have your local allowlist ([Planner identity](../start/install.md#planner-identity)). On pull requests, commits that touch `.gitagent/`, `EXECUTOR_LOG.md`, the hooks, that workflow, a skill's edit roots or a forbidden zone need an `[MSN-NNNN]` subject, unless the commit satisfies a [trusted automation](../concepts/enforcement-boundary.md#trusted-automation) rule or carries a valid break-glass note ([Break-glass](../reference/break-glass.md)). Without a trusted automation config the check fails closed.

A pull request carries one mission, and its Planner commit is part of that pull request. An approval that is already on the base branch does not count again, also after a squash or rebase merge: the Planner changes the mission file, a comment line is enough, and commits it once more. After such a merge the check knows the old approval by the mission file: it looks for exactly the approved text in the history of the base branch. So it misses a second use when that file changed between the approval and the merge, by a comment or by trace rows filled in later. The one exception is a release branch: when the head is the tip of a `release/*` branch on the remote and the base is the default branch, the check judges each pull request merged into it on its own. Each must have brought one mission, stamped by the Planner in that pull request, with a passing run record, without changes of its own after the record or edits in the merge, and nothing may have been pushed to the branch directly. Merging the release branch into the pull request after the record is fine ("Update branch"), unless somebody edited that merge by hand, for example to solve a conflict, or it changed files under the mission's own edit roots: then record again before the pull request is merged. The newest mission is then verified in full. The gates of the older ones do not run again: their run records, which are not signed, stand for them.

A merge that only brings the default branch in needs no mission. Merging it into a mission's own branch is fine too: only what the mission changed is judged, and `gantry perimeter --ci` takes a merge that git made without a conflict; one edited by hand that touches a protected file needs a signed commit. In a pull request into another branch than the default one, and on a release branch, the check names each merge that somebody edited by hand, for example to solve a conflict, and its files, so read them. In a pull request into the default branch nothing names it: look at the merge yourself. Whoever may create or push to `release/*` decides what this rule accepts: protect `release/**` against direct pushes, and limit who may create such a branch.

A branch that was merged into the base and back can leave Git with several starting points. The check then fails and asks you to merge the base branch once more, because the change can look empty although it undoes work.

The workflow takes pull requests into the default branch and into `release/*` (merge those with a merge commit: a squash or rebase loses what the release check reads); for another integration branch set the repository variable `GXT_INTEGRATION_BRANCH`. In another CI system, run `git remote set-head origin <default branch>` after the checkout when that branch is not `main` or `master`: the rules for releases and syncs need to know it. With a pinned org policy, fetch it first as the workflow does: `gantry policy pull`, then `git checkout -- .gitagent/foreman/POLICY.pointer.yaml` (or `.json`, the form your repository has), because the pull rewrites the pin that the checks compare. A private policy repository needs git credentials there. The workflow fetches nothing for a pull request that changes the policy's address: all three jobs stop there, before the signature check. Whoever merges that one past the red checks reads it first and compares its signature (`git log --show-signature`) with `PLANNER.signing.pub` on the base branch.

Each job installs `@jeger-ai/opengantry@^5` from npm and runs only `gantry` commands: `gantry doctor` and `gantry perimeter --ci` in `manifest`, `gantry ci msn-range` in `msn_commits`, `gantry ci verify-missions` in `mission_verify`. Mission gates run on a fresh checkout with only Node and `gantry` installed, so a gate that needs your project's dependencies installs them itself, for example in a gate script that runs `npm ci` first. The workflow is a managed asset: `gantry upgrade apply` replaces local edits to it.

## Run record export to a control plane

Teams that run an OpenGantry control plane ingest an export envelope from every pull request whose verify passes. The envelope (`envelope_schema_version` `2.0.0`) carries the mission's committed run record: `payload_b64` is the base64 of the canonical record JSON, and `signature`, present with `--sign`, is an SSH or GPG signature over those bytes with the git signing key. `gantry verify --export` writes it only after a pass judged by a run record; a failed verify, or a mission without a record, exits with an error and writes no envelope. Copy [`templates/.github/workflows/gxt-attest-ingest.yml`](https://github.com/jeger-ai/opengantry/blob/main/templates/.github/workflows/gxt-attest-ingest.yml) to `.github/workflows/` in your repository. From then on `gantry upgrade` keeps the copy current like the other managed files, and replaces local edits to it; the plan lists the change first.

| Name | Type | Purpose |
|------|------|---------|
| `PLANE_INGEST_URL` | variable | Public HTTPS base of the control plane |
| `PLANE_INGEST_TOKEN` | secret | From `planectl token-create` on the plane |

Without `PLANE_INGEST_URL` or `PLANE_INGEST_TOKEN` the workflow still runs `gantry verify` but skips `--export`, ingest and the ledger append. Missing optional hub config never fails a pull request.

**Order matters:**

1. Check out the pull request head with `fetch-depth: 0`.
2. Run `gantry verify --mission … --ci --export envelope.json` with `continue-on-error: true`.
3. `POST $PLANE_INGEST_URL/api/v1/attestations/ingest` with the bearer token; expect `202` and a `request_id`.
4. Poll `GET $PLANE_INGEST_URL/api/v1/ingest/requests/:request_id` until `status=chained`; fail on `rejected` or a timeout. A `202` alone is not cryptographic success.
5. Append the envelope to the compliance ledger with `gantry ledger append --from-envelope envelope.json`: a `receipt` entry with the record's `msn_id` and `run_record_sha256`.
6. Fail the job if verify failed.

To debug an export locally, on a mission whose run record is committed:

```bash
gantry verify --mission .gitagent/missions/MSN-NNNN.<slug>.yaml --export /tmp/envelope.json
```

SARIF and JUnit above are a separate path from the export envelope.

Design notes: [ADR-0027 verify export formats](https://github.com/jeger-ai/opengantry/blob/main/.gitagent/out-of-scope/ADR-0027-verify-export-formats.md), [ADR-0037 CI ingestion contract](https://github.com/jeger-ai/opengantry/blob/main/.gitagent/out-of-scope/ADR-0037-plane-deployment-and-ci-ingestion-contract.md), [ADR-0061 one record](https://github.com/jeger-ai/opengantry/blob/main/.gitagent/out-of-scope/ADR-0061-simplify-before-4-0.md).
