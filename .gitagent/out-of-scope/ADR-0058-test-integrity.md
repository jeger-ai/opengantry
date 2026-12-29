---
id: ADR-0058
title: Test integrity — a change must not pass by weakening the tests that judge it
status: ACTIVE
match_terms:
  - test integrity
  - assertion
  - skip
  - only
  - reward hacking
  - verify contract
  - tests
---

# ADR-0058: Test integrity — a change must not pass by weakening the tests that judge it

## Context

An agent caged to its scope and required to pass `verify` has a short path to exit `0` when a test is red: delete the test, add `.skip` or `.only`, replace an assertion with `expect(true)`, or wrap the failing call in an empty `catch`. Scope rules do not see it (the test file is usually inside the allowed paths), the checks pass, and a reviewer has to spot it. Regex `rules` over added lines can forbid `.only(` and `@pytest.mark.skip`, but nothing compares what the tests assert before and after the change.

## Decision

1. **A `tests` section in `verify.yaml`** (`opengantry.verify.v1`, additive): `files` (globs of test files, required) and `allow_reduction` (globs of test files whose assertions may go down or that may be deleted under this contract). gate.json has no such key; a task contract still gets the repository's `tests` through the inherited `verify.yaml` (ADR-0051 decision 8), its `files` added to the repository's, and its `allow_reduction` joined: the task approver's explicit decision, reported in the result.
2. **Four counts per changed test file, at the base and at the head** (amended by MSN-0503: the base is the merge base the change is measured from, with `--worktree` the base itself; the skip markers gain `.skipIf`, `.runIf`, `.fails`, `.fixme`, `t.skip()`, `{ skip: "reason" }` (since MSN-0511 in the arguments of a test call only; since MSN-0517 not in an arrow function there, and `.if`, `.todoIf`, `.failing`, `xcontext`, `xspecify` and a modifier after another name, `test.concurrent.skip`, count), `pytestmark`, `importorskip`, `skipTest`, `raise SkipTest` and `__test__ = False`), on code with comments blanked:
   - assertions (JS/TS: `expect(…)`, since MSN-0529 `expect.soft(…)` and `expect.poll(…)`, the latter not of a constant, `assert(…)`, `assert.x(…)`; Python: `assert` statements, `self.assert…(…)`, `pytest.raises(…)`);
   - skip and focus markers (`describe|it|test|context|suite .only|.skip|.todo`, `xit`, `xdescribe`, `xtest`, `fit`, `fdescribe`, `{ skip|only|todo: true }`; `@pytest.mark.skip|skipif|xfail`, `@unittest.skip…`, `pytest.skip(…)`);
   - trivially true assertions (`expect(true)`, `expect.soft(true)`, since MSN-0529 not when `toBe`, `toEqual` or `toStrictEqual` compares it with another literal, `assert(true)`, `assert.ok(true)`; `assert True`, `assert 1`);
   - empty catch blocks (`catch {}`, `catch (e) {}`, `.catch(() => {})`; `except …: pass`).
3. **Totals, not files.** The sum over all changed test files is compared: assertions must not go down (files under `allow_reduction` left out), the other three must not go up. Splitting, moving or renaming a test file passes; deleting tests or weakening them fails. The problem line names each file whose count moved; SARIF has one result per such file (`verify/test-assertions`, `verify/test-markers`, `verify/test-tautologies`, `verify/test-empty-catches`), JUnit one `tests` case.
4. **The result** carries `tests`: `allow_reduction`, each compared file's counts at base and head, files in a language verify does not read (`skipped`), and the metrics that got worse. Digest-only: counts, never test code. A result without a `tests` section has `tests: null`, so the verify-contract conformance goldens are re-recorded once.
   **New skipped tests** (added by MSN-0529, owner decision 2026-12-28, after issue #553 measured that 9.3 % of the changes that touch tests were stopped wrongly, over half of them for a conditional skip on a new test). A skip marker on a test that is new in the change does not count, under these conditions: (a) no test name of the base is missing over the changed test files, so a rename keeps the marker; (b) a group or class needs every test in it to be new, a marker for the whole file (Python: `pytestmark`, a skip at module level) a new file whose tests are all new; (c) no focus marker in the block; (d) the block can be read: a declaration that starts a line, a plain title as the first argument of the call (no `${…}`), an end by indentation, no test call inside that was not read; (e) in Python, no `pytest.skip`, `importorskip` or `SkipTest` that runs at import (a class body, a decorator, a signature), for it skips the whole module, and no fixture that is named like a test. Otherwise the marker counts. The assertions of such a test do not count either, so a live test cannot be hollowed out into a skipped one. `head` holds the counts without them, and `new_skipped` (present only above 0) says how many markers were let through. Tests are found by lines, not by a parser: a base test that a helper function registers is not seen when the call of that helper moves into a new skipped group, nor a new test function with a skip that the module itself calls at import, nor a new file skipped as a whole whose fixture an older test uses. Measured again on the same changes: 4.7 % (60 of 1,267), all 10 real weakenings stopped, none newly stopped, 7,327 of 7,329 constructed ones caught (the other two are one test that compares a constant with itself); the goal of 2 % is still missed. Markers inside strings counted until MSN-0544: blanking strings without a parser could hide a real one.
   **Fewer wrong stops** (added by MSN-0544, owner decision 2026-12-29, issue #553). (1) In JS/TS the text of a template string is blanked for all four counts, so a test kept as text is none, and a test of the base put between backticks is gone. The code in `${…}` stays. Where the scanner may misread a quote in one changed JS/TS file, all of them are counted as before, so a test that moves between files keeps its count: a `/` that could be a division or a regular expression on a line with a quote, a string or template open at the end, a `#!` line, and outside `.ts` files any JSX or HTML tag or comment. Titles are read from the text, so a title in backticks keeps its name. (2) In a new file a computed title is new too, while the older files keep as many computed titles as the base had; a block whose end was not read is not. (3) A new test with an always-true check or an empty catch is treated like a new skipped one: it does not count, nor do its assertions. Conditions (a) to (e) hold for all of them. Measured on the same changes: 46 of 1,267 (3.6 %) stopped, all 10 real weakenings stopped, none newly stopped. 30 of the 46 (2.4 %) have fewer assertions, as 9 of the 10 real weakenings do, so a count cannot tell them apart and `allow_reduction` is the answer; 16 (1.3 %) are wrong stops. The goal of 2 % for both together is not reached. Left out: letting a skip through when an earlier test is missing but no fewer tests run (3.2 %; it loosens (a)), and letting tests go with the code they tested (an agent could delete both).
5. **JS/TS and Python**, the languages verify already reads for imports. Others are listed as skipped.
6. **Not coverage.** Coverage depends on the runner and its configuration; it stays a `checks:` command with its own threshold. Mission verify does not get this section in 4.0; a mission's gate can run `gantry verify --contract`.

## Consequences

- The common ways to make a red suite green without fixing anything fail the run, whichever command wrote the test file.
- The counts are a heuristic over source text: a custom assertion helper (`assertThat`, `should`) is not counted, and an agent can trade one assertion for another that checks less. The section raises the bar; review still reads the diff.
- A legitimate reduction (deleting obsolete tests, a refactoring) needs `allow_reduction` in the contract the change is judged by, which is committed at the base or approved with the task, and shows in the result.
