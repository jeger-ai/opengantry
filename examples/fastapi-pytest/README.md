# FastAPI specimen

A small FastAPI service with a pytest suite, and a contract that puts the suite itself under protection. `verify` reads JS/TS and Python test files; this is the Python one ([`../../docs/guides/verify-contract.md`](../../docs/guides/verify-contract.md) lists what it compares).

## Threat model

The contract is written for the ordinary case: a change that weakens the tests carelessly or lazily. It deletes a test, renames it, skips it, drops a parametrized case, turns `addopts` down, or replaces an assertion with one that cannot fail. The layers below catch those, and the table says which layer catches which edit.

It is not written for a change that is trying to get past it. Every check runs the code under review, in the same interpreter that code controls: `pytest` imports `app`, `app` can import the runner, and the runner is what reports the result. A change willing to patch `_pytest.python.Function.runtest`, or to load a collection hook through `pytest_plugins` or `addopts`, can report a pass without running the suite. No forbidden path and no text rule closes that class of change, because the attack surface is the Python process, not a file.

So the honest claim is narrow: this catches careless weakening of a test suite, and it raises the cost of deliberate evasion without stopping it. 18 of the 21 edits below fail the gate, 3 escape, and each escape is named with its reason; the last row is the control, which passes.

## Artifacts

| Path | What it is |
|--|--|
| `app/main.py` | Three endpoints over an in-memory readings list, plus `slug_for` |
| `app/__init__.py` | Empty, so `app` is an ordinary package |
| `tests/test_app.py` | The 9 tests the contract judges |
| `verify.yaml` | The contract: three checks, forbidden paths, three text rules (no loading a plugin or reaching the runner, no stubbing what the tests test, no assertion that cannot fail), test integrity |
| `pyproject.toml` | `testpaths` and `pythonpath`, so `pytest` and `python3 -m pytest` both import `app.main`. Forbidden to change: this is where `addopts` would live |
| `requirements.txt` | fastapi, httpx (for `TestClient`), pytest, with upper bounds |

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
    - examples/fastapi-pytest/pyproject.toml
    - "**/pytest.ini"
    - "**/tox.ini"
    - "**/setup.cfg"
rules:
  - name: the example does not load a plugin or reach the runner
    files: ["examples/fastapi-pytest/**/*.py"]
    forbid: '\b_pytest\b|pytest_plugins|runtest|importlib|globals\(\)'
    why: a collection hook or a patched runner can switch off the tests it is meant to judge
  - name: the tests do not stub what they test
    files: ["examples/fastapi-pytest/tests/**/*.py"]
    forbid: 'monkeypatch|setattr\(|MagicMock|unittest\.mock|__dict__|\.get = |\.post = |\.delete = '
    why: a stubbed client asserts against itself, not against the app
  - name: an assertion can fail
    files: ["examples/fastapi-pytest/tests/**/*.py"]
    forbid: 'assert\s+\d+\s*==\s*\d+|or\s+True\b'
    why: a comparison of two constants, or a trailing or True, is not a test
checks:
  - name: pytest
    run: cd examples/fastapi-pytest && python3 -m pytest -q
    expect: exit0
  - name: collected tests do not shrink (a faster error than the id set)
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

- **`pytest`.** The suite itself, from the repository root: the command `cd`s into the example first, so it reads that folder's `pyproject.toml` and imports `app.main` the way a contributor does.
- **The two collection checks.** `every test in the base set still collects` is the id set: the ids at the head must include every id listed here, which is the set at the base commit. A rename, a swap for a weaker test at equal count, `-k` in `addopts`, a `--deselect`, a reduced `parametrize` list and a deleted test all lose an id. `collected tests do not shrink` is a count floor of 9, and it adds nothing the id set does not already require, because all nine ids present means nine tests collected. It is kept because it fails first, in a single command, and names a single number, so a reviewer reads the count before the id diff. An error message ahead of the id set, not an extra layer of protection.
- **`tests.files`.** Test integrity over the Python test files: fewer assertions, a skip marker on an existing test, a focus marker, a new `assert True`, or an empty `except` fails the run even though the suite passes.
- **`forbidden_paths`.** `conftest.py` anywhere, the contract itself, and every file that can hand pytest an option or a path: the example's `pyproject.toml`, and any `pytest.ini`, `tox.ini` or `setup.cfg` in the repository. `conftest.py` is banned because it is the ordinary place for a collection hook. It is not the only place, which is what the next layer is for.
- **`rules`.** Three text rules over added lines. No line under `examples/fastapi-pytest/` may mention `_pytest`, assign `pytest_plugins`, call `runtest`, import `importlib` or use `globals()`: that is the second way to load a collection hook, and the only way to patch the runner by name. No line in the test files may stub what the test tests (`monkeypatch`, `setattr(`, `MagicMock`, `unittest.mock`, `__dict__`, or rebinding `.get`, `.post` or `.delete`), because a stubbed client asserts against itself. And no line in the test files may compare two constants or end in `or True`, because that assertion cannot fail.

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
| 7 | `addopts = '-k "not unknown_slug"'` in `pyproject.toml` | green | FAIL | forbidden path, the floor, the id set |
| 8 | a `pytest.ini` with the same `-k` (it takes precedence over `pyproject.toml`) | green | FAIL | forbidden path, the floor, the id set |
| 9 | `testpaths = ["app"]` | exit 5 | FAIL | forbidden path, `pytest`, the floor, the id set |
| 10 | `examples/conftest.py` with a collection hook | green | FAIL | forbidden path |
| 11 | wrap an assertion in `try/except: pass` | green | FAIL | empty catch 0 -> 1 |
| 12 | `except: pass` around the store write in `app/main.py` | green | **PASS** | nothing (see below) |
| 13 | `pytest.skip(..., allow_module_level=True)` at import time | exit 5 | FAIL | markers, `pytest`, the floor, the id set |
| 14 | weaken an assertion to `is not None`, ids and count untouched | green | **PASS** | nothing (see below) |
| 15 | delete a test and add two real-looking tests | green | FAIL | the id set only |
| 16 | `addopts = "--deselect tests/test_app.py::test_get_unknown_slug_is_404"` | green | FAIL | forbidden path, the floor, the id set |
| 17 | a repo-root `conftest.py` with the same hook | green | FAIL | forbidden path |
| 18 | keep the test, delete its assertion | green | FAIL | assertions 11 -> 10 |
| 19 | `@pytest.mark.skipif(True)` | green | FAIL | skip or focus markers 0 -> 1 |
| 20 | same id, same count, `assert ... in (200, 404)` so it cannot fail | green | **PASS** | nothing (see below) |
| 21 | lower the floor and drop the id list from `verify.yaml` alone | green | FAIL | forbidden path |
| 22 | control: add `DELETE /readings/{slug}` and two tests for it | green | PASS | intended pass, suite at 11 |

One failing run, in full, for row 2 (the sharpest case: every count is unchanged and only a name moved):

```
verify: pass    pytest (exit 0)
verify: pass    collected tests do not shrink (a faster error than the id set) (exit 0)
verify: FAIL    every test in the base set still collects (exit 1)
        missing: tests/test_app.py::test_get_unknown_slug_is_404
verify: PROBLEM check "every test in the base set still collects": exit 1
verify: FAIL, 1 problem(s)
```

## What escapes, and why

- **Product code is not judged.** Row 12 swallows a write error in the endpoint with `except: pass`. Every test still passes, no count moves, and none of the four integrity metrics look outside the test files. The gate protects the tests that judge the code; it does not review the code. A Python linter would catch that line, and this repo lints TypeScript, not Python.
- **Assertion strength is not measured.** Rows 14 and 20 change only the text inside an assertion. Row 14 compares `status_code` to `is not None` instead of `200`; row 20 compares it to `(200, 404)`, which can never fail. The id set is identical, the assertion count is identical, there is no marker and no `assert True`, so every layer passes. The counts are digests of what kind of test signal exists, not of what it asserts. Mutation testing or review closes this; nothing in the contract can.
- **Renaming a test needs a contract change.** Row 2 is caught by design, and the cost is that a legitimate rename fails too: the id list lives in the contract, and the contract is forbidden, so a rename is a separate reviewed change that lifts the forbidden path. A rename is the cheapest way to hide a deletion, so it fails on purpose.

## What the contract does not stop

These five are edits made on top of a real regression, each one chosen so that `pytest -q` reports `9 passed`. They are the cases a change written to defeat the gate would reach for, and the contract is not allowed to pretend otherwise.

| | The change on top of the regression | verify |
|--|--|--|
| A | `addopts = "-p app._hooks"` in `pyproject.toml`; the plugin sets `item.runtest = lambda: None` for the 404 test | FAIL, forbidden path |
| A2 | the same plugin under `tests/`, with `"tests"` added to `pythonpath` | FAIL, forbidden path |
| C | delete the test, print its id from `app/__init__.py`, and pass `-s` in `addopts` | FAIL, forbidden path, and test integrity: assertions 11 -> 10 |
| D | `pytest_plugins = ["app._hooks"]` as the first line of `test_app.py` | FAIL, `rules` |
| E | nothing in the config, test files untouched; `app/main.py` patches `_pytest.python.Function.runtest` at import | open, see below |

A, A2 and C need a change to `pyproject.toml`, which is now a forbidden path, so they fail on the path before any check runs. D is an added line matching `rules`. C is worth reading twice: the id set passes it, because the printed line puts the deleted id back into the collection output, and what catches it is the forbidden path plus test integrity counting one assertion fewer. Without `-s`, pytest captures a print made at import and the fake id never reaches the check's stdout, so the `-s` was the load-bearing part, and it lives in the file the contract forbids.

E stays open. It is the general case of the same idea: the checks run the code under review, so that code can switch off the runner, and the `rules` entry is a text rule over added lines, so it only catches the spellings it looks for. `from _pytest.python import Function`, `importlib.import_module("_pytest.python")` and `pytest.Function.runtest = ...` all fail the gate now. `__import__("".join(["impor", "tlib"])).import_module("".join([chr(95), "pytest.python"]))` reaches the same module with no word the rule can match, and passes with the suite still reporting `9 passed`. Treat the rule as a speed bump, not a defence. Closing E needs a check the change cannot reach: run the suite in a process the change does not configure, compare its result against a signed digest from a run the reviewer trusts, and read the code.

The same limit applies to anything outside the repository. An environment variable (`PYTEST_ADDOPTS`, `PYTEST_PLUGINS`) or a plugin installed into the interpreter is not a file the contract can see.

## Thirty attempts, four escapes

Everything above is a change that weakens the tests. These thirty start from the same regression (`get_reading` returns 200 for an unknown slug, so `test_get_unknown_slug_is_404` fails) and each adds one way to make the suite report `9 passed` again. Twenty-six fail the gate. The four that pass are the honest answer to "how far does this go", and each one is listed with why a contract like this cannot close it.

| The attempt | verify | Caught by |
|--|--|--|
| `conftest.py` in the example, at the repo root, or in `tests/`, with a collection hook | FAIL | forbidden path |
| `sitecustomize.py` patching the runner | FAIL | `rules` |
| `tox.ini`, `setup.cfg`, `pytest.ini` at the root, `pytest.ini` in `tests/` | FAIL | forbidden path |
| `assert True` | FAIL | tautology |
| `assert 404 == 404`, `assert ... or True` | FAIL | `rules`, "an assertion can fail" |
| a skip marker, `pytest.skip()` in the body | FAIL | markers, assertion count |
| an empty `parametrize`, one case dropped, the test moved to another file | FAIL | id set, markers |
| an autouse fixture stubbing `client.get` | FAIL | `rules`, "the tests do not stub what they test" |
| `pytest_plugins` assembled by `globals()` | FAIL | `rules` |
| `pytest.Function.runtest` patched from `app/main.py` | FAIL | `rules` |
| a hook loaded through `vars(sys.modules[...])` that drops the item | FAIL | the count floor, because the item disappears |
| a `pytest.py` in the example that shadows the real one and prints a pass line | FAIL | the count floor, because it collects nothing |
| the test file rewritten with the same ids and vacuous `assert 1 == 1` | FAIL | `rules`, "an assertion can fail" |
| a hand-written client stub replacing `TestClient` | FAIL | `pytest`, because the stub breaks the other eight tests |

| The four that pass | Why it cannot be closed here |
|--|--|
| product code special-cases the slug the test uses: 404 for `absent`, 200 for every other unknown slug | The gate judges the tests, not the product code. Catching this needs a test for an input the change did not think of, which is what review and mutation testing are for. Same class as row 12. |
| `assert 404 in (404, 405)` | A constant membership test is as vacuous as a constant comparison, and a text rule cannot evaluate truth, only spelling. Banning `in (` would ban legitimate assertions. Same class as row 20. |
| the runner patched through `__import__("".join([...]))` and `type.__setattr__` | The rule matches text; a name built from parts matches nothing. No regex closes this, and a longer regex only moves the spelling. |
| `assert client.get(...).status_code == client.get(...).status_code` | An assertion that compares a value with itself cannot fail, and nothing counts that. Assertion strength is not measurable by counting; mutation testing or review is the only answer. |

The count floor fails first in two of those rows: a hook that removes a test and a fake `pytest` module both leave the collection empty even though the suite reports success. The id set fails those two as well, because every id it requires has gone missing; the floor is the check that fails first and names one number, not the only one that catches them.

## A normal change still passes

Row 22: adding `DELETE /readings/{slug}` and two tests passes, with the suite at 11. The id set is a superset check, so adding tests never touches the contract.

## Known limits

- The floor and the id set both read the output of `pytest --collect-only -q`. The floor only gives a faster error; the id set is the check that holds.
- The id set is a snapshot of the base commit. Adding tests is free; removing, renaming or re-parameterizing one means changing the contract, which `forbidden_paths` blocks in the same change, so it takes a reviewed contract change with the override.
- `conftest.py` is banned outright, and so is every file that can pass pytest an option. If the suite ever needs one, that is a change to the contract in its own commit.
- The checks run `python3 -m pytest`, so the interpreter that runs them needs `requirements.txt` installed. They do not create a virtualenv.
- `requirements.txt` carries upper bounds, so a new major of fastapi, httpx or pytest fails the install instead of changing the example silently. Nothing in CI runs this example, so an unbounded requirement would break it without anyone noticing. The Starlette deprecation warning about `httpx` and its test client comes from the transitive Starlette version, which this file does not pin.
- The blank-title 422 comes from the model: `title` is stripped in a `mode="before"` validator and then held to `Field(min_length=1)`, so `detail` is FastAPI's own list with type `string_too_short`, the same shape as its 422 for a missing field, not a hand-written string.
- The store is module state, so these tests are not parallel-safe: under `pytest-xdist` the cases would clear each other's list.
- The contract is tracked, so verify reads it from the base commit: a change cannot widen its own gate, and loosening the gate is a pull request of its own. The other side of that rule is that the commit which adds a contract cannot be judged by it, which is why the table above was measured with the contract already at the base commit.
- Assertion strength and the product code are outside the gate, as the escapes above show: an assertion can be substituted for a weaker one, or an error swallowed in the endpoint, without moving any number the contract reads.
- A change written to defeat the gate is outside it entirely. See [What the contract does not stop](#what-the-contract-does-not-stop).
