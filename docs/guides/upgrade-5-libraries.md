---
title: "Library code from 4.x to 5"
description: "What changes for code that imports @jeger-ai/opengantry-verify or @jeger-ai/opengantry/kernel: functions return Effects and have new names."
section: guides
order: 17
---

# Library code from 4.x to 5

This page is for code that imports OpenGantry. To upgrade a repository, see [Upgrade from 4.x to 5](upgrade-5.md).

`@jeger-ai/opengantry-verify` and `@jeger-ai/opengantry/kernel` are written with [Effect](https://effect.website). A function that reads files, runs git or signs returns an Effect and has a new name that ends in `Effect`, so code written for 4.x stops at the import. You run it with the `Effect` and the live layer the same package exports:

```ts
// 4.x
import { runVerifyContract } from "@jeger-ai/opengantry-verify";
const result = runVerifyContract({ cwd: repo, base: "origin/main" });

// 5
import { Effect, VerifyLive, runVerifyContractEffect } from "@jeger-ai/opengantry-verify";
const result = await Effect.runPromise(runVerifyContractEffect({ cwd: repo, base: "origin/main" }).pipe(Effect.provide(VerifyLive)));
```

Use the `Effect` from the package, not your own copy of `effect`: the package carries its own runtime. From 5.1 on `@jeger-ai/opengantry-verify` carries its own type declarations too and no longer installs `effect`, so TypeScript refuses a mix. If your own code imports `effect`, list it in your `package.json`.

| 4.x | 5 |
|-----|---|
| `runVerifyContract`, `checkVerifyResult`, `writeVerifyBaseline`, `parseVerifyContract`, `adaptPlan`, `contentDigestAt`, `verifyFactoryCandidate` return a value or throw | `runVerifyContractEffect`, `checkVerifyResultEffect` and so on; run them as above |
| `signVerifyResultKeyless`, `checkKeylessSignature` return a Promise | `signVerifyResultKeylessEffect`, `checkKeylessSignatureEffect`; `VerifyLive` includes the Sigstore client |
| `await verifyMission(input)` from the kernel | `await Effect.runPromise(verifyMissionEffect(input).pipe(Effect.provide(KernelLive)))` |
| `loadGovernanceBundle`, `buildVerifyResultPayload` | `loadGovernanceBundleEffect`, `buildVerifyResultPayloadEffect`; `evaluateScope` stays a plain function |
| `options` of `verifyMission` accept `json`, `sign`, `exportPath` and other flags of the command, and ignore them | Only what a verify evaluates. Remove the rest: TypeScript names them in an object literal, not in a variable you pass |
| `gateExecAdapter` of the kernel returns a Promise | It returns an Effect: `(command, ctx) => Effect.promise(() => yourAdapter(command, ctx))`. It writes the output to `ctx.gateLogPath` itself. The gate passes only with `exitCode` 0, no `findings` and the mission's success text in that log |
| `error instanceof GantryUserError` | `isRefusal(error)` of the same package. `gxtCode`, `message`, `hint` and `exitCode` are the same. A file that cannot be read fails with a tagged error (`_tag` `NotFound`, `TransientIo` or `FsFailed`) |
| `verifyInput.parse(value)` (zod) | `Effect.runSync(decodeVerifyInputEffect(value))`: refuses unknown keys as before and returns a `VerifyInput` |
| `COMMITLY_GATE_SCHEMA` | Removed. Use `GATE_SCHEMA`; contracts with the older name are still read |

Search for every call of these functions. One that is made only for its exception, such as `parseVerifyContract(text, file)` in a `try`, needs `await Effect.runPromise(…)` like the others: an Effect that nobody runs checks nothing.

`verifyResultSarif`, `verifyResultJUnit`, `verifyDependenciesProblem`, the schema constants and the result types are unchanged.

Within 5.x the exported types and services may gain members. Read them; if you implement one of the services yourself, expect to add methods in a minor release.
