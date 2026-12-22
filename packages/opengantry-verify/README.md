# @jeger-ai/opengantry-verify

Decide whether a change may land, from one contract, in any git repository. No `.gitagent/` directory, no missions: a `verify.yaml` (or a JSON gate contract, `gate.json`) says where the change may write, how large it may be, which added lines, imports and layer edges are forbidden, that the tests may not be weakened, and which commands must pass.

```bash
npx @jeger-ai/opengantry-verify --base origin/main
# installed (npm install -g @jeger-ai/opengantry-verify): gantry-verify --base origin/main
```

```yaml
# verify.yaml
schema: opengantry.verify.v1
scope: { allowed_paths: [src/billing], forbidden_paths: [src/billing/migrations] }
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
import { Effect, VerifyLive, runVerifyContract } from "@jeger-ai/opengantry-verify";

const result = await Effect.runPromise(runVerifyContract({ cwd: repo, base: "origin/main" }).pipe(Effect.provide(VerifyLive)));
if (result.status === "fail") console.error(result.problems.join("\n"));
```

Every function that reads, runs or signs returns an Effect (5.0): `runVerifyContract`, `checkVerifyResult`, `writeVerifyBaseline`, `parseVerifyContract`, `adaptPlan`, `signVerifyResultKeyless`, `checkKeylessSignature`, `verifyFactoryCandidate` and `contentDigestAt`. Run them with the `Effect` and `VerifyLive` this package exports, never with another copy of `effect`. Their errors are refusals: `isRefusal(e)` is true, and `e.gxtCode`, `e.message`, `e.hint` and `e.exitCode` say what happened, how to fix it and how a CLI should exit (they replace the `GantryUserError` class of 4.x); a usage problem is an `InputRefusal` with a `GXT_VERIFY_*` code (`GXT_ADAPT_PLAN_INVALID` for `adaptPlan`). Keyless signing needs the `SigstoreApi` service: `VerifyLive` provides `SigstoreLive`, which loads `sigstore` only when a signature is made or checked.

The rest of the API: `parseVerifyContract`, `adaptPlan` (another framework's plan to a `verify.yaml`), `verifyResultSarif`, `verifyResultJUnit` (pure), `signVerifyResultKeyless`, `checkKeylessSignature`, `verifyDependenciesProblem` (pure) (checks the dependency section of an `opengantry.verify-result.v2` result against its strict schema), `contentDigestAt` (an Effect over `GitService`: the content digest a `file:` dependency approval names, or null), the schema constants and the result types. A contract with a `dependencies` section produces `opengantry.verify-result.v2`; a reader that only knows v1 must refuse it. See [the dependency verdict downstream](https://github.com/jeger-ai/opengantry/blob/main/docs/guides/verify-dependencies.md#using-the-verdict-downstream).

Results never hold file contents or command output. The only network use is keyless signing and its check, and only when you ask for it.

Import `verifyFactoryCandidate`, `verifyInput`, and the TypeScript type `VerifyInput` from `@jeger-ai/opengantry-verify` to evaluate factory candidates. `verifyInput` is an Effect Schema: decode untrusted input with `Schema.decodeUnknownSync(verifyInput)` (from `effect`), or pass it to `verifyFactoryCandidate`, an Effect that decodes it and fails with `GXT_VERIFY_INPUT_INVALID` on invalid input.

Runtime dependencies: `effect` (for the types) and `sigstore` (loaded only for keyless signatures). No native modules, no install scripts. Node.js `^24.15.0 || >=26`.

Docs: [Verify a change without missions](https://opengantry.ai/docs/guides/verify-contract/) · contract design [ADR-0051](https://github.com/jeger-ai/opengantry/blob/main/.gitagent/out-of-scope/ADR-0051-standalone-verify-contract.md) · keyless signatures [ADR-0055](https://github.com/jeger-ai/opengantry/blob/main/.gitagent/out-of-scope/ADR-0055-keyless-verify-signatures.md).

License: Apache-2.0. The bundle inlines `yaml` (ISC); its license is kept at the end of the bundle file that holds it.
