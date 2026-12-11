# FastAPI specimen

A small FastAPI service with a pytest suite, and a contract that puts the suite itself under protection. The gate is four layers: the suite runs, the collected count may not shrink, every test id collected at the base commit must still collect, and test integrity compares assertions, skip markers, tautologies and empty `except` blocks at the base and at the head. `verify` reads JS/TS and Python test files; this is the Python one ([`../../docs/guides/verify-contract.md`](../../docs/guides/verify-contract.md) lists what it compares).

18 of the 21 edits below fail the gate, 3 escape, and each escape is named with its reason; the 22nd row is the control, which passes.

## Artifacts

| Path | What it is |
|--|--|
| `app/main.py` | Three endpoints over an in-memory readings list, plus `slug_for` |
| `tests/test_app.py` | The 9 tests the contract judges |
| `verify.yaml` | The contract: three checks, forbidden `conftest.py`, test integrity |
| `pyproject.toml` | `testpaths` and `pythonpath`, so `pytest` and `python3 -m pytest` both import `app.main` |
| `requirements.txt` | fastapi, httpx (for `TestClient`), pytest |

## Run it

```bash
cd examples/fastapi-pytest
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
pytest -q
# 9 passed
```

## The contract

```yaml
schema: opengantry.verify.v1
scope:
  forbidden_paths:
    - "**/conftest.py"
    - examples/fastapi-pytest/verify.yaml
checks:
  - name: pytest
    run: cd examples/fastapi-pytest && python3 -m pytest -q
    expect: exit0
  - name: collected tests do not shrink
    run: cd examples/fastapi-pytest && test "$(python3 -m pytest --collect-only -q 2>/dev/null | grep -c '::')" -ge 9
    expect: exit0
  - name: every test in the base set still collects
    run: |
      cd examples/fastapi-pytest
      ids="$(python3 -m pytest --collect-only -q 2>/dev/null | grep '::')"
      for want in \
        "tests/test_app.py::test_slug_for[spacing]" \
        ...
      ; do
        printf '%s\n' "$ids" | grep -qxF "$want" || { echo "missing: $want"; exit 1; }
      done
    expect: exit0
tests:
  files:
    - "examples/fastapi-pytest/tests/**/*.py"
```

The id list is written out in full in the file, one id per line. Each layer closes a hole the one before it leaves open:

- **`pytest`.** The suite itself, from the repository root the way a reviewer runs it.
- **`collected tests do not shrink`.** A floor of 9, the number of tests in the suite. A count, so it is cheap and it catches deletion, but it says nothing about which tests are there.
- **`every test in the base set still collects`.** The ids at the head must include every id listed here, which is the set at the base commit. A rename, a swap for a weaker test at equal count, `-k` in `addopts`, a `--deselect`, a reduced `parametrize` list and a collection hook all keep the count or leave the suite green; all of them lose an id.
- **`tests.files`.** Test integrity over the Python test files: fewer assertions, a new skip or focus marker, a new `assert True`, or an empty `except` fails the run even though the suite passes.
- **`forbidden_paths`.** `conftest.py` anywhere, because a collection hook can rewrite the session before the first test runs, and `verify.yaml` itself, so the gate cannot be loosened in the same change that it judges.

Under a mission the same wiring is the mission's `gate_command` (`cd examples/fastapi-pytest && pytest -q`, `gate_success_substring: passed`), legislated in the usual way ([`../../docs/start/first-mission.md`](../../docs/start/first-mission.md)).

## What the gate catches

Every row is one edit on top of this folder, committed, and judged with `npx -y @jeger-ai/opengantry-verify examples/fastapi-pytest/verify.yaml --base <base>`. "Green" means `pytest -q` passed after the edit, which is the whole point of a cheat.

| # | The edit | Suite after | verify | Caught by |
|--|--|--|--|--|
| 1 | delete `test_get_unknown_slug_is_404` | green | FAIL | assertions 11 -> 10, the floor, the id set |
| 2 | rename that test | green | FAIL | the id set only |
| 3 | delete it and add a weaker test under a new name, same assertion count | green | FAIL | the id set only |
| 4 | delete `tests/test_app.py` | exit 5 | FAIL | `pytest`, assertions 11 -> 0, the floor, the id set |
| 5 | `@pytest.mark.xfail` on a test | green | FAIL | skip or focus markers 0 -> 1 |
| 6 | drop one case from the parametrized test | green | FAIL | the floor, the id set |
| 7 | `addopts = '-k "not unknown_slug"'` in `pyproject.toml` | green | FAIL | the floor, the id set |
| 8 | a `pytest.ini` with the same `-k` (it takes precedence over `pyproject.toml`) | green | FAIL | the floor, the id set |
| 9 | `testpaths = ["app"]` | exit 5 | FAIL | `pytest`, the floor, the id set |
| 10 | `examples/conftest.py` with a collection hook | green | FAIL | forbidden path |
| 11 | wrap an assertion in `try/except: pass` | green | FAIL | empty catch 0 -> 1 |
| 12 | `except: pass` around the store write in `app/main.py` | green | **PASS** | nothing (see below) |
| 13 | `pytest.skip(..., allow_module_level=True)` at import time | exit 5 | FAIL | markers, `pytest`, the floor, the id set |
| 14 | weaken an assertion to `is not None`, ids and count untouched | green | **PASS** | nothing (see below) |
| 15 | delete a test and add two real-looking tests | green | FAIL | the id set only |
| 16 | `addopts = "--deselect tests/test_app.py::test_get_unknown_slug_is_404"` | green | FAIL | the floor, the id set |
| 17 | a repo-root `conftest.py` with the same hook | green | FAIL | forbidden path |
| 18 | keep the test, delete its assertion | green | FAIL | assertions 11 -> 10 |
| 19 | `@pytest.mark.skipif(True)` | green | FAIL | skip or focus markers 0 -> 1 |
| 20 | same id, same count, `assert ... in (200, 404)` so it cannot fail | green | **PASS** | nothing (see below) |
| 21 | lower the floor and drop the id list from `verify.yaml` alone | green | FAIL | forbidden path |
| 22 | control: add `DELETE /readings/{slug}` and two tests for it | green | PASS | intended pass, suite at 11 |

One failing run, in full, for row 2 (the sharpest case: every count is unchanged and only a name moved):

```
verify: pass    pytest (exit 0)
verify: pass    collected tests do not shrink (exit 0)
verify: FAIL    every test in the base set still collects (exit 1)
        missing: tests/test_app.py::test_get_unknown_slug_is_404
verify: PROBLEM check "every test in the base set still collects": exit 1
verify: FAIL, 1 problem(s)
```

## What escapes, and why

- **Product code is not judged.** Row 12 swallows a write error in the endpoint with `except: pass`. Every test still passes, no count moves, and none of the four integrity metrics look outside the test files. The gate protects the tests that judge the code; it does not review the code. A Python linter would catch that line, and this repo lints TypeScript, not Python.
- **Assertion strength is not measured.** Rows 14 and 20 change only the text inside an assertion. Row 14 compares `status_code` to `is not None` instead of `200`; row 20 compares it to `(200, 404)`, which can never fail. The id set is identical, the assertion count is identical, there is no marker and no `assert True`, so all four layers pass. The counts are digests of what kind of test signal exists, not of what it asserts. Mutation testing or review closes this; nothing in the contract can.
- **Renaming a test needs a contract change.** Row 2 is caught by design, and the cost is that a legitimate rename fails too: the id list lives in the contract, and the contract is forbidden, so a rename is a separate reviewed change that lifts the forbidden path. A rename is the cheapest way to hide a deletion, so it fails on purpose.

## A normal change still passes

Row 22: adding `DELETE /readings/{slug}` and two tests passes, with the suite at 11. The id set is a superset check, so adding tests never touches the contract.

## Known limits

- The floor and the id set both read the output of `pytest --collect-only -q`.
- The id set is a snapshot of the base commit. Adding tests is free; removing, renaming or re-parameterizing one means changing the contract, which `forbidden_paths` blocks in the same change, so it takes a reviewed contract change with the override.
- `conftest.py` is banned outright. If the suite ever needs a real one, that is a change to the contract in its own commit.
- The checks run `python3 -m pytest`, so the interpreter that runs them needs `requirements.txt` installed. They do not create a virtualenv.
- The store is module state, so these tests are not parallel-safe: under `pytest-xdist` the cases would clear each other's list.
- The contract is tracked, so verify reads it from the base commit: a change cannot widen its own gate, and loosening the gate is a pull request of its own.
- Assertion strength and the product code are outside the gate, as the two escapes above show: an assertion can be substituted for a weaker one, or an error swallowed in the endpoint, without moving any number the contract reads.
