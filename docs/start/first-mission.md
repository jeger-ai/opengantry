---
title: "Your first mission"
description: "From an empty repository to a planned, approved, executed and recorded change, with commands you can copy."
section: start
order: 3
---

# Your first mission

This page takes an empty repository to one verified change: planned, approved, done and recorded. Every command below runs in a test of each release, in this order, in a new repository. In a repository of your own, [land the setup of step 1 first](install.md#land-the-setup-first), then do each mission on a new branch.

You need Git and Node.js 24.15 or a later 24.x, or Node.js 26 or newer ([Install](install.md)). To be asked instead of typing the commands, run `gantry init --tutorial`.

## 1. Set up the repository

```bash
npm install -g @jeger-ai/opengantry
gantry init --yes --no-ci
gantry planner set "$(git config user.email)"
git config core.hooksPath .githooks
git add -A
git commit -m "Add OpenGantry"
gantry doctor
```

`gantry planner set` makes you the **Planner**, the person whose commits approve work. It writes a file that Git ignores. For your team and for CI, commit the list instead ([Planner identity](install.md#planner-identity)).

Leave out `--no-ci` to get the pull request checks as a GitHub workflow.

## 2. Plan the mission

A mission names the work, the skill that sets its scope, and the **gate**: the command that must pass. The skill `logic` of the starter manifest may edit `src/lib/` and `src/utils/`.

```bash
gantry interrogate "logic: add a sum function" --skill-key logic --gate-command "node --test"
```

This exits 2 with one question. The gate is not on the skill's list of known gates, so a person has to accept it. Write the answer to a file, in your own words. The `finding_id`, the kind, the question and the hypothesis are the ones the command printed:

```bash
mkdir -p .gitagent/tmp
cat > .gitagent/tmp/answers.json <<'JSON'
[
  {
    "finding_id": "a443c7679bb1",
    "kind": "missing_test_criteria",
    "question": "Gate command is not on the skill allowlist. Authorize this gate and its success criteria on the record.",
    "hypothesis": "Planner accepts gate_command \"node --test\" with documented success substring for verify.",
    "operator_answer": "Yes. node --test runs every test file of the repository and exits 1 when one fails."
  }
]
JSON
gantry legislate "logic: add a sum function" --msn MSN-0001 --skill-key logic --gate-command "node --test" --interrogation-file .gitagent/tmp/answers.json
```

When `legislate` still misses an answer, it prints the array to complete, so you can also start there. A question about a **Tier-3** risk also needs `"adr_refs": ["ADR-0001"]`, the decision record that allows the work. An intent that does not name a skill, such as "First change", raises such a question.

To save the question next time, list the gate in the manifest under the skill's `gate_commands`.

## 3. Approve it

The approval is a commit of the mission file by the Planner. Read the file first.

```bash
git add .gitagent/missions/MSN-0001.*.yaml
git commit -m "[MSN-0001] Plan: add a sum function"
gantry mission pin .gitagent/missions/MSN-0001.*.yaml
```

The pin is optional: `verify` and `runtime env` then use this mission without `--mission`. With the strict hook (`gantry hook install`), pin a mission before you commit its file.

## 4. Do the work

You or an agent edit inside the scope and commit under the mission's id:

```bash
mkdir -p src/lib
echo 'export const sum = (a, b) => a + b;' > src/lib/sum.mjs
cat > src/lib/sum.test.mjs <<'JS'
import test from "node:test";
import assert from "node:assert/strict";
import { sum } from "./sum.mjs";
test("sum adds", () => assert.equal(sum(2, 3), 5));
JS
git add src
git commit -m "[MSN-0001] Add sum"
```

To run an agent inside the scope, wrap its command: `gantry runtime exec --mission <file> -- <agent command>` gives it the scope, and fails when the agent has changed a forbidden zone by the time it ends ([Enforcement boundary](../concepts/enforcement-boundary.md)). `eval "$(gantry runtime env)"` gives a shell the scope as `GANTRY_*` variables.

## 5. Verify and record

```bash
gantry verify --record
git add .gitagent/runs/MSN-0001.json
git commit -m "[MSN-0001] Run record"
gantry verify
```

`gantry verify --record` checks the approval, the scope and the gate on the committed tree and writes the **run record**. Commit it: from now on `gantry verify` passes only while the code is the one the record names. When something fails, `gantry verify --fix` shows what to do, and `gantry verify --json` gives an agent the findings.

```bash
git log --grep='MSN-0001' --oneline
```

lists the plan, the work and the record. That is the audit trail.

## In a pull request

The checks of `gxt-validate.yml` ask for the same three commits in the pull request: one plan, the work, one record. An approval counts for one pull request; for another one the Planner changes the mission file, a comment line is enough, and commits it again. In a clone with a remote, `gantry ci verify-missions --base origin/main --head HEAD` runs the check on your machine; in the repository of this page, use the commit `Add OpenGantry` as the base.

## When a step fails

Look the `GXT_*` code up in [Troubleshooting](../guides/troubleshooting.md). If the page does not help, file an issue with the command, its output and the version from `gantry --version`.

## Let an agent draft the mission

`gantry legislate --from-intent "<story>" --msn MSN-NNNN --skill-key <key>`, run in a terminal, proposes the scope from the repository and asks you to approve it. In Cursor the Mission Architect does the same in the chat ([Missions](../concepts/missions.md)).

Next, [wire your agent](../guides/agents.md).
