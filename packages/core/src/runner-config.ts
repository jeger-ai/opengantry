// MSN-0443 (#400 S2.8d, spec v5.4 C1, ADR-0064, ADR-0065): test-runner config is part of the enforcement boundary by
// default. A plugin loaded through it can no-op the tests or force exit 0 without touching a test file (#435 review).
import { pathMatchesGlobPattern } from "./path-glob.js";

/**
 * The runner config files, matched by basename anywhere in the tree. `pyproject.toml` is the whole file (spec v5.4
 * decision 1); `package.json` is off the list (decision 2: a known gap, with the test-count ratchet R2 as the backstop).
 */
export const RUNNER_CONFIG: readonly string[] = [
  "**/pytest.ini", "**/tox.ini", "**/setup.cfg", "**/pyproject.toml", "**/conftest.py",
  "**/vitest.config.*", "**/vitest.workspace.*", "**/jest.config.*", "**/.mocharc.*",
];

/** Whether a repository-relative path is a runner config file. */
export function isRunnerConfig(repoRelPath: string): boolean {
  return RUNNER_CONFIG.some((glob) => pathMatchesGlobPattern(repoRelPath, glob));
}
