# @jeger-ai/opengantry-verify

Decide whether a change may land, from one contract, in any git repository. No `.gitagent/` directory, no missions: a `verify.yaml` (or a JSON gate contract, `gate.json`) says where the change may write, how large it may be, which added lines, imports and layer edges are forbidden, that the tests may not be weakened, and which commands must pass.

```bash
npx @jeger-ai/opengantry-verify@5 --base origin/main
# installed (npm install -g @jeger-ai/opengantry-verify): gantry-verify --base origin/main
```

```yaml
# verify.yaml
schema: opengantry.verify.v1
scope: { allowed_paths: [src/billing], forbidden_paths: [src/billing/migrations] }   # allow_new: [dir] takes new files only
size: { max_added_lines: 400, exclude: ["**/*.snap"] }
rules:
  - { name: no console, files: ["src/**/*.ts"], forbid: "console\\.log\\(", why: use the logger }
imports:
  - { name: services know no HTTP, files: ["src/billing/services/**"], forbid: [express] }
tests:
  files: ["**/*.test.ts"]   # fewer assertions, new .skip/.only, expect(true) or empty catch blocks fail
checks:
  - { name: unit tests, run: npm test, expect: exit0 }
```

Exit `0` when the change passes, `1` when it does not, `2` when verify cannot run (no base, a broken contract, not a git repository). A committed contract is read from the base commit, so a branch cannot weaken the contract it is judged by.

`gantry-verify [contract] [options]` is `gantry verify --contract` from the full [`@jeger-ai/opengantry`](https://www.npmjs.com/package/@jeger-ai/opengantry) package, built from the same sources:

| Option | What it does |
|--------|--------------|
| `--base <ref>` | The base commit (required for a committed contract) |
| `--worktree` | Include uncommitted and untracked work: the check before you commit |
| `--quick` | Skip heavy checks |
| `--baseline` | At the base, record which checks already fail, so later runs fail only on new failures |
| `--out <file>` | Write the digest-only result (`opengantry.verify-result.v1`) |
| `--check-result <file>` | Pass only if that result passed for this HEAD, base and contract |
| `--sign`, `--sign keyless` | With `--out`: sign the result with your git signing key, or with Sigstore through the CI job's OIDC identity |
| `--allowed-signers <file>`, `--certificate-identity <regexp>` | With `--check-result`: require a signature by a listed key, or a keyless one by a matching identity |
| `--json`, `--format sarif\|junit` | The result on stdout as JSON, SARIF 2.1.0 (code scanning) or JUnit XML |

As a library:

```ts
import { Effect, VerifyLive, runVerifyContractEffect } from "@jeger-ai/opengantry-verify";

const result = await Effect.runPromise(runVerifyContractEffect({ cwd: repo, base: "origin/main" }).pipe(Effect.provide(VerifyLive)));
if (result.status === "fail") console.error(result.problems.join("\n"));
```

Every function that reads, runs or signs returns an Effect, and its name ends in `Effect` (5.0): `runVerifyContractEffect`, `checkVerifyResultEffect`, `writeVerifyBaselineEffect`, `parseVerifyContractEffect`, `adaptPlanEffect`, `signVerifyResultKeylessEffect`, `checkKeylessSignatureEffect`, `verifyFactoryCandidateEffect` and `contentDigestAtEffect`. Run them with the `Effect` and `VerifyLive` this package exports, never with another copy of `effect`. Most errors are refusals: this package's `isRefusal(e)` is true (it does not know refusals of the kernel, which has its own), and `e.gxtCode`, `e.message`, `e.hint` and `e.exitCode` say what happened, how to fix it and how a CLI should exit (they replace the `GantryUserError` class of 4.x); a file that cannot be read or written fails with a tagged error instead (`e._tag` is `NotFound`, `TransientIo` or `FsFailed`), so keep a fallback; a usage problem is an `InputRefusal` with a `GXT_VERIFY_*` code (`GXT_ADAPT_PLAN_INVALID` for `adaptPlanEffect`). Keyless signing needs the `SigstoreApi` service: `VerifyLive` provides `SigstoreLive`, which loads `sigstore` only when a signature is made or checked.

The rest of the API: `parseVerifyContractEffect`, `adaptPlanEffect` (another framework's plan to a `verify.yaml`), `verifyResultSarif`, `verifyResultJUnit` (pure), `signVerifyResultKeylessEffect`, `checkKeylessSignatureEffect`, `verifyDependenciesProblem` (pure) (checks the dependency section of an `opengantry.verify-result.v2` result against its strict schema), `contentDigestAtEffect` (an Effect over `GitService`: the content digest a `file:` dependency approval names, or null), the schema constants and the result types. A contract with a `dependencies` section produces `opengantry.verify-result.v2`; a reader that only knows v1 must refuse it. See [the dependency verdict downstream](https://github.com/jeger-ai/opengantry/blob/main/docs/guides/verify-dependencies.md#using-the-verdict-downstream).

Results never hold file contents or command output. The only network use is keyless signing and its check, and only when you ask for it.

Import `verifyFactoryCandidateEffect` and the type `VerifyInput` to evaluate factory candidates. Pass untrusted input straight to `verifyFactoryCandidateEffect`: it refuses invalid input and unknown keys with `GXT_VERIFY_INPUT_INVALID`. To check input earlier, use `Effect.runSync(decodeVerifyInputEffect(raw))`, which refuses the same and returns a `VerifyInput`. `verifyInput` is the Effect Schema behind both; its default decoder drops unknown keys, and a schema works only with the `Effect` this package exports.

Runtime dependency: `sigstore` (loaded only for keyless signatures). Effect is part of the bundle, and its type declarations are in `dist/types/effect/`; do not mix them with an `effect` package of your own. TypeScript needs `@types/node`, and `"types": ["node"]` from TypeScript 6 on. No native modules, no install scripts. Node.js `^24.15.0 || >=26`, on Linux and macOS. Native Windows is not supported (checks need `sh`); use WSL2.

Docs: [Verify a change without missions](https://opengantry.ai/docs/guides/verify-contract/) · contract design [ADR-0051](https://github.com/jeger-ai/opengantry/blob/main/.gitagent/out-of-scope/ADR-0051-standalone-verify-contract.md) · keyless signatures [ADR-0055](https://github.com/jeger-ai/opengantry/blob/main/.gitagent/out-of-scope/ADR-0055-keyless-verify-signatures.md).

License: Apache-2.0. `dist/THIRD-PARTY-NOTICES.txt` holds the licenses of the packages the bundle inlines (`effect`, `@effect/platform-node-shared`, `yaml`).

This package and `@jeger-ai/opengantry-cage` share command names with the full package. Before you install `@jeger-ai/opengantry` globally, run `npm uninstall -g @jeger-ai/opengantry-cage @jeger-ai/opengantry-verify`.
