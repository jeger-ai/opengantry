# Missions

Store mission files here (`.md` or `.yaml`) for `gantry verify`.

Quick start:

1. Configure `.gitagent/foreman/MANIFEST.yaml` skill keys and roots.
2. Name the Planner: `gantry planner set "$(git config user.email)"`.
3. Legislate with explicit id:

```bash
gantry legislate "<intent>" --msn MSN-0001 --skill-key <manifest-key> [--gate-command "<cmd>"] [--interrogation-file <answers.json>]
```

Duplicate `msn_id` values fail closed by default; use `--allow-duplicate` only for intentional migration flows. New missions have no trace rows: commit the work, run `gantry verify --mission <file> --record`, and commit the run record it writes.

For the full specimen runbook, see the upstream OpenGantry adoption guide:
https://opengantry.ai/docs/start/first-mission/
