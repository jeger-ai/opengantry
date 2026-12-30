// MSN-0545 (issue #554): a letter such as "ü" has two Unicode forms, one character (C) or "u" with a mark (D). A rule covers both.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { gitChildEnv } from "#git/git-env.js";
import { getRepoRoot } from "./test-git.js";

const CLI = path.join(getRepoRoot(), "dist", "cli", "index.js");
const POSIX_ONLY = { skip: process.platform === "win32" };
const MAC_ONLY = { skip: process.platform === "darwin" ? false : "only macOS keeps both forms as one file" };
const C = (s: string): string => s.normalize("NFC");
const D = (s: string): string => s.normalize("NFD");
const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync("git", ["-c", "user.name=x", "-c", "user.email=x@example.org", "-c", "commit.gpgsign=false", ...args], { cwd, env: gitChildEnv(), encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};
function repo(files: Record<string, string>): string {
  const dest = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "og-name-forms-")));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dest, rel)), { recursive: true });
    fs.writeFileSync(path.join(dest, rel), text);
  }
  git(dest, "init", "-q", "-b", "main");
  git(dest, "add", "-A");
  git(dest, "commit", "-qm", "base");
  return dest;
}
/** `gantry cage --no-watch …`, not waiting in place, so that the forms run side by side. */
async function cage(cwd: string, ...args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [CLI, "cage", "--no-watch", ...args], { cwd, env: gitChildEnv(), stdio: ["ignore", "pipe", "pipe"] });
  const said = { stdout: "", stderr: "" };
  for (const out of ["stdout", "stderr"] as const) child[out].setEncoding("utf8").on("data", (part: string) => (said[out] += part));
  const status = await new Promise<number | null>((resolve, reject) => child.once("error", reject).once("close", resolve));
  return { status, ...said };
}
/** A caged command that writes `file`; what the cage said, its changes with the name in form C, and the file afterwards. */
async function write(dest: string, file: string, ...flags: string[]) {
  const work = `const fs = require("fs"); fs.mkdirSync(require("path").dirname(${JSON.stringify(file)}), { recursive: true }); fs.writeFileSync(${JSON.stringify(file)}, "NEW\\n")`;
  const r = await cage(dest, "--json", ...flags, "--", process.execPath, "-e", work);
  assert.notEqual(r.stdout, "", r.stderr);
  const changes = (JSON.parse(r.stdout) as { changes: { path: string; kind: string; rule: string }[] }).changes;
  const abs = path.join(dest, file);
  return { status: r.status, changes: changes.map((c) => `${C(c.path)} ${c.kind} ${c.rule}`), paths: changes.map((c) => c.path), after: fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : null, said: r.stderr };
}
const FORMS = [[C, C], [C, D], [D, C], [D, D]] as const;

test("a protect rule covers a file in either form, and an allowed folder allows it", POSIX_ONLY, async () => {
  await Promise.all(FORMS.map(async ([rule, name]) => {
    const file = name("src/prüfung.txt");
    for (const entry of [`path: "${rule("src/prüfung.txt")}"`, `glob: "${rule("**/prüfung.*")}"`, `glob: "${rule("src/pr?fung.txt")}"`]) {
      const r = await write(repo({ ".cage.yaml": `protect:\n  - ${entry}\n`, [file]: "OLD\n" }), file);
      assert.deepEqual([r.status, r.changes, r.after], [3, [C("src/prüfung.txt modified cage_protect")], "OLD\n"], `${entry} ${r.said}`);
      if (process.platform !== "darwin") assert.deepEqual(r.paths, [file], "the report has the name as it is on disk");
    }
    const inside = name("prüfung/a.txt");
    const open = await write(repo({ ".cage.yaml": `allow_only: ["${rule("prüfung/**")}"]\n`, [inside]: "OLD\n" }), inside);
    assert.deepEqual([open.status, open.changes, open.after], [0, [], "NEW\n"], open.said);
  }));
});

test("a path rule covers a file in either form where the scan does not look, also below a folder and beside its twin", POSIX_ONLY, async () => {
  await Promise.all(FORMS.map(async ([rule, name]) => {
    const file = name("node_modules/prüfung/größe.txt");
    for (const entry of ["node_modules/prüfung/größe.txt", "node_modules/prüfung"]) {
      const files = { ".cage.yaml": `protect:\n  - path: "${rule(entry)}"\n`, [C(file)]: "OLD\n", [file]: "OLD\n", [name("node_modules/prüfung/free.txt")]: "OLD\n" };
      const r = await write(repo(files), file);
      assert.deepEqual([r.status, r.changes, r.after], [3, [C(`${file} modified cage_protect`)], "OLD\n"], `${entry} ${r.said}`);
    }
  }));
});

test("a path rule holds in a folder that can be opened but not listed", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const [folder, file] = ["node_modules/private", C("node_modules/private/prüfung.txt")];
  const dest = repo({ ".cage.yaml": `protect:\n  - path: "${file}"\n`, [file]: "OLD\n" });
  fs.chmodSync(path.join(dest, folder), 0o311);
  const r = await write(dest, file);
  fs.chmodSync(path.join(dest, folder), 0o755);
  assert.deepEqual([r.status, r.changes, r.after], [3, [`${file} modified cage_protect`], "OLD\n"], r.said);
});

test("a rule for another name does not cover it", POSIX_ONLY, async () => {
  const file = "src/prufung.txt"; // no mark at all: another letter
  const r = await write(repo({ ".cage.yaml": `protect:\n  - path: "${D("src/prüfung.txt")}"\n`, [file]: "OLD\n" }), file);
  assert.deepEqual([r.status, r.changes, r.after], [0, [], "NEW\n"], r.said);
});

test("--allow-new takes a new file in either form, and no file that is there in the other one", POSIX_ONLY, async () => {
  await Promise.all(FORMS.map(async ([flag, name]) => {
    const dest = repo({ [name("prüfung/schlüssel.txt")]: "OLD\n" });
    const fresh = await write(dest, name("prüfung/größe.txt"), "--allow-new", flag("prüfung"));
    assert.deepEqual([fresh.status, fresh.changes, fresh.after], [0, [], "NEW\n"], fresh.said);
    // On Linux this is a second file beside the first, on macOS the first itself: neither may change.
    const twin = await write(dest, (name === C ? D : C)("prüfung/schlüssel.txt"), "--allow-new", flag("prüfung"));
    assert.equal(twin.status, 3, twin.said);
    assert.equal(twin.after, process.platform === "darwin" ? "OLD\n" : null, "undone");
    assert.equal(fs.readFileSync(path.join(dest, name("prüfung/schlüssel.txt")), "utf8"), "OLD\n");
  }));
});

test("the push guard refuses a commit that changes a protected file in either form", POSIX_ONLY, async () => {
  await Promise.all(FORMS.map(async ([rule, name]) => {
    const file = name("src/prüfung.txt");
    const dest = repo({ ".cage.yaml": `protect:\n  - path: "${rule("src/prüfung.txt")}"\n`, [file]: "OLD\n" });
    const remote = fs.mkdtempSync(path.join(os.tmpdir(), "og-name-forms-remote-"));
    git(remote, "init", "-q", "--bare");
    git(dest, "remote", "add", "origin", remote);
    git(dest, "push", "-q", "origin", "main");
    const work = `echo NEW > "${file}"; git add -A && git -c user.name=x -c user.email=x@example.org -c commit.gpgsign=false commit -qm w && git push -q origin HEAD:main; echo pushed=$?`;
    const r = await cage(dest, "--", "sh", "-c", work);
    assert.match(r.stdout, /pushed=1/, r.stderr);
    assert.match(r.stderr, /push refused: outgoing commits change protected paths: /);
  }));
});

test("on macOS both forms are one file: written or made again under the other one, it comes back once", MAC_ONLY, async () => {
  for (const [stored, used] of [[D, C], [C, D]] as const) {
    const [file, other] = [stored("src/prüfung.txt"), used("src/prüfung.txt")];
    for (const [flags, entry] of [[[], `glob: "${C("**/prüfung.*")}"`], [[], `path: "${used("src/prüfung.txt")}"`], [["--allow-only", "free/**"], `path: "${used("src/prüfung.txt")}"`], [["--allow-only", "free/**"], `glob: "${C("**/prüfung.*")}"`]] as const) {
      for (const again of ["", "fs.rmSync(f); "]) {
        const dest = repo({ ".cage.yaml": `protect:\n  - ${entry}\n`, [file]: "OLD\n" });
        fs.chmodSync(path.join(dest, file), 0o664);
        const work = `const fs = require("fs"), f = ${JSON.stringify(other)}; ${again}fs.writeFileSync(f, "NEW\\n")`;
        const r = await cage(dest, "--json", ...flags, "--", process.execPath, "-e", work);
        const said = `${flags.join(" ")} ${again}${r.stdout}${r.stderr}`;
        assert.equal(r.status, 3, said);
        const changes = (JSON.parse(r.stdout) as { changes: { path: string; kind: string; rule: string }[] }).changes;
        assert.deepEqual(changes.filter((c) => c.kind !== "added").map((c) => [C(c.path), c.rule]), [[C("src/prüfung.txt"), "cage_protect"]], said);
        assert.equal(fs.statSync(path.join(dest, file)).mode & 0o777, 0o664, "the file as it was, not as git would check it out");
        const left = fs.readdirSync(path.join(dest, "src"));
        assert.deepEqual(left.map(C), [C("prüfung.txt")], said);
        assert.equal(fs.readFileSync(path.join(dest, file), "utf8"), "OLD\n", said);
        assert.equal(git(dest, "status", "--porcelain"), "", said);
      }
    }
  }
});
