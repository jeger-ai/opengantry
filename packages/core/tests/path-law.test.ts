import test from "node:test";
import assert from "node:assert/strict";
import { globToRegExp, newTo, pathMatchesGlobPattern, patternCoversPath } from "../src/path-glob.js";
import { judgePath, pathLaw, tightenPathLaw, type PathLawRule } from "../src/path-law.js";

// Today's cage rule table (packages/cage/src/cage-rules.ts) written as a path law: the fixture step 3 ports onto.
const deny = (id: string, source: string, patterns: string[], extra: Partial<PathLawRule> = {}): PathLawRule => ({ id, source, patterns, effect: "deny", overridable: true, ...extra });
const floor: PathLawRule[] = [
  deny("ci_config", "builtin", [".github/workflows", ".gitlab-ci.yml", ".circleci", "azure-pipelines.yml"]),
  deny("git_control", "builtin", [".git/config", ".git/hooks"], { overridable: false }),
  deny("cage_config", "builtin", [".cage.yaml"], { overridable: false }),
  deny("manifest_forbidden_zone", "manifest", ["secrets"]),
  deny("secrets", "builtin", ["**/.env", "**/.env.*"], { except: ["**/.env.example"] }),
  { id: "lockfile", source: "builtin", patterns: ["**/package-lock.json", "**/yarn.lock"], effect: "report", overridable: true },
  deny("cage_protect", "cage_yaml", ["**/*.pem"]),
  { id: "cage_protect", source: "cage_yaml", patterns: ["docs/notes"], effect: "report", overridable: true },
];
// Under a freeze the lockfile rule itself denies (one row, its effect is the freeze), and the manifests join it.
const freeze: PathLawRule[] = [
  deny("dependency_manifest", "builtin", ["**/package.json", "**/requirements*.txt"], { except: ["**/vendor/**"] }),
];
const cage = pathLaw({ rules: floor });
const rule = (law = cage, path: string, overrides: string[] = []) => judgePath(law, path, overrides);

test("cage floor: built-in, manifest and .cage.yaml rules with their modes and sources", () => {
  assert.deepEqual(rule(cage, ".github/workflows/ci.yml"), { rule: "ci_config", source: "builtin", effect: "deny", pattern: ".github/workflows", overridden: false });
  assert.equal(rule(cage, ".env")?.rule, "secrets");
  assert.equal(rule(cage, "app/.env.local")?.rule, "secrets");
  assert.equal(rule(cage, "app/.env.example"), null);
  assert.deepEqual(rule(cage, "secrets/k.txt"), { rule: "manifest_forbidden_zone", source: "manifest", effect: "deny", pattern: "secrets", overridden: false });
  assert.deepEqual(rule(cage, "web/package-lock.json"), { rule: "lockfile", source: "builtin", effect: "report", pattern: "**/package-lock.json", overridden: false });
  assert.deepEqual(rule(cage, "certs/a.pem"), { rule: "cage_protect", source: "cage_yaml", effect: "deny", pattern: "**/*.pem", overridden: false });
  assert.equal(rule(cage, "docs/notes/a.md")?.effect, "report");
  assert.equal(rule(cage, "src/app.ts"), null);
  assert.equal(rule(cage, "package.json"), null, "manifests are free until dependencies are frozen");
});

test("a dependency freeze adds deny rules; the strictest effect outranks the report rule, vendor stays free", () => {
  const frozen = pathLaw({ rules: [...floor.map((r) => (r.id === "lockfile" ? { ...r, effect: "deny" as const } : r)), ...freeze] });
  assert.deepEqual(rule(frozen, "package-lock.json"), { rule: "lockfile", source: "builtin", effect: "deny", pattern: "**/package-lock.json", overridden: false });
  assert.equal(rule(frozen, "package.json")?.rule, "dependency_manifest");
  assert.equal(rule(frozen, "py/requirements-dev.txt")?.rule, "dependency_manifest");
  assert.equal(rule(frozen, "vendor/x/package.json"), null);
  assert.deepEqual(rule(frozen, "package-lock.json", ["package-lock.json"]), { rule: "lockfile", source: "builtin", effect: "report", pattern: "**/package-lock.json", overridden: true }, "an override on a frozen lockfile is announced, not hidden behind the report rule");
});

test("overrides lower an overridable deny to report and never touch harness rules", () => {
  assert.deepEqual(rule(cage, ".github/workflows/ci.yml", [".github/workflows"]), { rule: "ci_config", source: "builtin", effect: "report", pattern: ".github/workflows", overridden: true });
  assert.equal(rule(cage, ".cage.yaml", [".cage.yaml"])?.effect, "deny");
  assert.equal(rule(cage, ".git/hooks/pre-push", [".git"])?.effect, "deny");
  const overlap = pathLaw({ rules: [...floor, deny("cage_protect", "cage_yaml", [".git/hooks"])] });
  assert.deepEqual(rule(overlap, ".git/hooks/x", [".git/hooks"]), { rule: "git_control", source: "builtin", effect: "deny", pattern: ".git/hooks", overridden: false });
  assert.equal(rule(cage, "web/package-lock.json", ["web"])?.overridden, false, "a report rule is not overridden");
});

test("a scope is an area: outside it is denied, a rule on the same path keeps its own name, overrides relax it", () => {
  const scoped = pathLaw({ rules: floor, areas: [{ id: "out_of_scope", source: "cage_yaml", patterns: ["src/**"], overridable: true }] });
  assert.equal(rule(scoped, "src/a/b.ts"), null);
  assert.deepEqual(rule(scoped, "README.md"), { rule: "out_of_scope", source: "cage_yaml", effect: "deny", pattern: null, overridden: false });
  assert.equal(rule(scoped, ".github/workflows/ci.yml")?.rule, "ci_config");
  assert.equal(rule(scoped, "docs/notes/a.md")?.rule, "out_of_scope", "deny outranks the report rule");
  assert.deepEqual(rule(scoped, "README.md", ["README.md"]), { rule: "out_of_scope", source: "cage_yaml", effect: "report", pattern: null, overridden: true });
  const both = pathLaw({ areas: [...scoped.areas, { id: "out_of_scope", source: "flag", patterns: ["src/a"], overridable: true }] });
  assert.equal(rule(both, "src/a/x.ts"), null);
  assert.equal(rule(both, "src/b/x.ts")?.source, "flag", "areas intersect: neither list widens the other");
});

// Today's mission classification (law.test.ts) as a path law: transport, forbidden zones, roots, perimeter.
const skill = pathLaw({
  areas: [{ id: "outside_roots", source: "skill", patterns: ["src/cli/"], overridable: false }],
  rules: [
    deny("forbidden_zone", "skill", [".gitagent/foreman/"], { overridable: false }),
    { id: "protected_path", source: "skill", patterns: ["**/.gxt-skill.yaml", ".gitagent/planner/RULES.md"], effect: "planner", overridable: false },
  ],
  exempt: ["EXECUTOR_LOG.md"],
});

test("mission scope: transport is exempt, then forbidden zones, then roots, then the perimeter", () => {
  assert.equal(rule(skill, "EXECUTOR_LOG.md"), null);
  assert.equal(rule(skill, ".gitagent/foreman/MANIFEST.yaml")?.rule, "forbidden_zone");
  assert.equal(rule(skill, "src/cli/lib/x.ts"), null);
  assert.equal(rule(skill, "./src/cli"), null);
  assert.equal(rule(skill, "docs/x.md")?.rule, "outside_roots");
  assert.equal(rule(skill, "src/cli2/x.ts")?.rule, "outside_roots");
  assert.deepEqual(rule(skill, "src/cli/a/.gxt-skill.yaml"), { rule: "protected_path", source: "skill", effect: "planner", pattern: "**/.gxt-skill.yaml", overridden: false });
  assert.equal(rule(skill, ".gitagent/planner/RULES.md")?.rule, "outside_roots", "deny outranks planner");
});

test("tightenPathLaw appends levels: a lower level narrows and can never widen or add exemptions", () => {
  const contract = tightenPathLaw(skill, {
    areas: [{ id: "outside_roots", source: "contract", patterns: ["src/cli/lib/", "docs/"], overridable: false }],
    rules: [deny("forbidden_zone", "contract", ["src/cli/lib/secret/"], { overridable: false })],
  });
  assert.equal(rule(contract, "src/cli/lib/a.ts"), null);
  assert.equal(rule(contract, "src/cli/x.ts")?.source, "contract");
  assert.equal(rule(contract, "docs/a.md")?.source, "skill", "the contract's wider area does not reopen docs/");
  assert.equal(rule(contract, "src/cli/lib/secret/k.ts")?.source, "contract");
  assert.equal(rule(contract, ".gitagent/foreman/x")?.source, "skill", "upper rules come first among equals");
  assert.deepEqual(contract.exempt, ["EXECUTOR_LOG.md"]);
  assert.equal(rule(pathLaw(), "anything/at/all"), null);
});

test("names are compared in one Unicode form; only the raw glob keeps its own (MSN-0545)", () => {
  const forms = (s: string): string[] => [s.normalize("NFC"), s.normalize("NFD")];
  for (const file of forms("a/prüfung/ñ.txt")) {
    for (const p of [...forms("a/prüfung"), ...forms("**/ñ.*"), "a/pr?fung"]) assert.ok(patternCoversPath(p, file), `${p} ${file}`);
    for (const p of forms("**/prüfung/ñ.txt")) assert.ok(pathMatchesGlobPattern(file, p));
    for (const p of ["a/prufung", ...forms("a/prüfun")]) assert.equal(patternCoversPath(p, file), false);
    for (const there of forms("a/prüfung/ñ.txt")) assert.equal(newTo([there])(file), false);
    for (const there of forms("a/prüfung")) assert.equal(newTo([there])(file), false, "below a file");
    assert.equal(newTo(["a/prufung/n.txt"])(file), true);
  }
  const [c, d] = forms("pakete/ü") as [string, string];
  assert.deepEqual([globToRegExp(d).test(d), globToRegExp(d).test(c)], [true, false], "npm's workspace names are compared as npm writes them");
});

test("a rule with anyCase covers a path in any case; areas, overrides, exceptions and other rules are exact (MSN-0546)", () => {
  const any = pathLaw({ rules: floor.map((r) => ({ ...r, anyCase: true })), areas: [{ id: "out_of_scope", source: "flag", patterns: ["src", "**/.env*"], overridable: true }] });
  assert.deepEqual(rule(any, "src/.ENV"), { rule: "secrets", source: "builtin", effect: "deny", pattern: "**/.env", overridden: false }, "the pattern as it is written");
  assert.equal(rule(any, "src/.GitHub/workflows/x")?.rule, undefined, "a path is still a path");
  assert.equal(rule(any, ".GitHub/Workflows/x")?.rule, "ci_config");
  assert.equal(rule(any, "src/\u017fecrets/K.PEM")?.rule, "cage_protect");
  assert.equal(rule(any, "\u017fecrets/k")?.rule, "manifest_forbidden_zone", "the long s is an s in upper case");
  const own = (pattern: string, anyCase: boolean) => pathLaw({ rules: [{ ...deny("cage_protect", "cage_yaml", [pattern]), anyCase }] });
  for (const [pattern, path] of [["stra?e", "straße"], ["?stanbul", "\u0130stanbul"], ["STRASSE/x", "straße/x"], ["STRA\u1E9EE", "straße"], ["stra?e", "STRAßE"], ["λόγος.*", "λόγος.txt"], ["λόγος.*", "ΛΌΓΟΣ.TXT"], ["vitest.config.*", "vitest.con\uFB01g.ts"], ["??.pem", "\u{1F511}.PEM"], ["\u1F80\u0301.txt", "\u03B1\u0313\u0301\u0345.txt"], ["stra?e/\u00FC", "STRAßE/u\u0308"]] as const) {
    assert.ok(judgePath(own(pattern, true), path), `${pattern} ${path}`);
  }
  assert.ok(judgePath(own("stra?e", false), "straße"), "covered before, and still");
  assert.equal(rule(any, "src/.env.example"), null);
  assert.equal(rule(any, "src/.ENV.example")?.rule, "secrets");
  assert.equal(rule(any, "SRC/a.ts")?.rule, "out_of_scope");
  assert.equal(rule(any, "src/.ENV", ["src/.env"])?.effect, "deny");
  assert.equal(rule(any, "src/.ENV", ["src/.ENV"])?.effect, "report");
  assert.equal(rule(cage, ".ENV"), null, "without anyCase nothing changes");
});
