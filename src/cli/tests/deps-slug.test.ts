import test from "node:test";
import assert from "node:assert/strict";
import { expectRefusal, runTest } from "#core/testing/run-test.js";
import { GXT_ERROR } from "#core/error-codes.js";
import {
  assertSafeFetchRef,
  depsRefForRepo,
  depsSlug,
  gitUrlForRepo,
} from "#plane/deps-slug.js";

test("deps-slug: canonical host/owner/repo becomes a deps ref and https URL", async () => {
  assert.equal(await runTest(depsSlug("github.com/jeger-ai/producer")), "github-com-jeger-ai-producer");
  assert.equal(
    await runTest(depsRefForRepo("github.com/jeger-ai/producer")),
    "refs/gxt/deps/github-com-jeger-ai-producer",
  );
  assert.equal(await runTest(gitUrlForRepo("github.com/jeger-ai/producer")), "https://github.com/jeger-ai/producer.git");
});

test("deps-slug: rejects shell metacharacters in repo and ref", async () => {
  await expectRefusal(gitUrlForRepo("github.com/foo/bar;id"), GXT_ERROR.DEPENDENCY_UNFETCHED);
  await expectRefusal(gitUrlForRepo("github.com/foo/bar$(whoami)"), GXT_ERROR.DEPENDENCY_UNFETCHED);
  await expectRefusal(gitUrlForRepo("/tmp/repo;rm"), GXT_ERROR.DEPENDENCY_UNFETCHED);
  await expectRefusal(assertSafeFetchRef("refs/gxt/ledger;id"), GXT_ERROR.DEPENDENCY_UNFETCHED);
  await expectRefusal(assertSafeFetchRef("refs/gxt/../HEAD"), GXT_ERROR.DEPENDENCY_UNFETCHED);
});
