# Test fixtures

## adopter-4.1.0

A repository as `gantry init --yes` of the published `@jeger-ai/opengantry@4.1.0` leaves it (issue #400, spec v5.3 G12, MSN-0416): the starting point of the 5.0 upgrade test. Made by `bash scripts/make-adopter-fixture.sh 4.1.0`, which installs 4.1.0 from the npm registry (`--ignore-scripts`, dependency ranges as of 2026-11-26), runs its `init --yes` in a new repository with a fixed identity and date, and copies the tree without `.git`. Re-running it gives the same files. Do not edit these files by hand: they stand for what 4.1.0 shipped.
