// MSN-0415 (#400 S1.4): GitService over ProcService, so both layers (and the test layers) share one implementation.
// Each run is `git -C <root> …` with gitChildEnv() (MSN-0266); the semantics are those of git.ts (MSN-0389).
import path from "node:path";
import { Effect, Layer } from "effect";
import { CLI_NAME } from "#core/constants.js";
import { gitChildEnv } from "./git-env.js";
import { DEFAULT_MAX_BUFFER } from "./proc-service.js";
import { GitBroken, GitFailed, type GitRunOptions, type GitRunResult, GitService, NotARepository, ProcService } from "./services.js";

const text = (bytes: Uint8Array): string => Buffer.from(bytes).toString("utf8");

const DIFFS = new Set(["diff", "diff-tree", "log", "show"]);
/** `ignore = all` in .gitmodules, a file of the change under review, hides a submodule from git's diffs unless the call says otherwise. */
function showSubmodules(args: ReadonlyArray<string>): ReadonlyArray<string> {
  const at = args.findIndex((a, i) => !a.startsWith("-") && args[i - 1] !== "-c");
  return DIFFS.has(args[at] ?? "") ? [...args.slice(0, at + 1), "--ignore-submodules=untracked", ...args.slice(at + 1)] : args;
}

export const GitServiceLive = Layer.effect(
  GitService,
  Effect.gen(function* () {
    const proc = yield* ProcService;

    const runBytes = (root: string, args: ReadonlyArray<string>, options: GitRunOptions = {}): Effect.Effect<GitRunResult<Uint8Array>, GitBroken> => {
      const env = gitChildEnv(options.env);
      if (options.indexFile) env.GIT_INDEX_FILE = options.indexFile;
      if (options.objects) Object.assign(env, { GIT_OBJECT_DIRECTORY: options.objects.dir, GIT_ALTERNATE_OBJECT_DIRECTORIES: options.objects.also.map((d) => `"${Array.from(Buffer.from(d), (b) => `\\${b.toString(8).padStart(3, "0")}`).join("")}"`).join(":") });
      return proc
        .run("git", ["-C", root, ...showSubmodules(args)], { env, maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER, ...(options.input !== undefined ? { input: options.input } : {}) })
        .pipe(
          // As gitRunBytes: the broken reason, then whatever git wrote to stderr.
          Effect.mapError((e) => new GitBroken({ args, message: e.stderr ? `${e.message}\n${e.stderr}` : e.message })),
          Effect.map((r) => ({ ok: r.status === 0, status: r.status, stdout: r.stdout, stderr: text(r.stderr) })),
        );
    };
    const run = (root: string, args: ReadonlyArray<string>, options?: GitRunOptions) =>
      runBytes(root, args, options).pipe(Effect.map((r) => ({ ...r, stdout: text(r.stdout) })));

    const output = (root: string, args: ReadonlyArray<string>, options: { maxBuffer?: number; code?: string } = {}) =>
      run(root, args, { maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER }).pipe(
        Effect.flatMap((r) => {
          if (r.ok) return Effect.succeed(r.stdout);
          const message = `${CLI_NAME}: git ${args.join(" ")} failed: ${r.stderr.trim().split("\n")[0] || `exit ${String(r.status)}`}`;
          return Effect.fail(new GitFailed({ args, message, ...(options.code !== undefined ? { code: options.code } : {}) }));
        }),
      );

    const blobAt = (root: string, rev: string, rel: string, maxBuffer = DEFAULT_MAX_BUFFER) =>
      Effect.gen(function* () {
        const failed = (message: string) => new GitFailed({ args: ["blobAt", rev, rel], message });
        // "./a" would list nothing: never "absent".
        if (rel.split("/").some((c) => c === "" || c === "." || c === "..")) return yield* Effect.fail(failed(`not a normalized repository path: ${JSON.stringify(rel)}`));
        const listed = yield* run(root, ["--literal-pathspecs", "ls-tree", "-z", "--full-tree", rev, "--", rel]);
        if (!listed.ok) return yield* Effect.fail(failed(listed.stderr.trim() || "git ls-tree failed"));
        const entry = listed.stdout.split("\0").find((e) => e.slice(e.indexOf("\t") + 1) === rel);
        if (entry === undefined) return null;
        if (entry.split(" ")[1] !== "blob") return yield* Effect.fail(failed(`${rel} at ${rev.slice(0, 12)} is not a file`));
        const blob = yield* run(root, ["cat-file", "blob", `${rev}:${rel}`], { maxBuffer });
        return blob.ok ? blob.stdout : yield* Effect.fail(failed(blob.stderr.trim() || "git cat-file failed"));
      });

    const repoRoot = (cwd: string) => {
      const notRepo = new NotARepository({ cwd, message: "not inside a git repository" });
      return proc.run("git", ["rev-parse", "--show-toplevel"], { cwd, env: gitChildEnv() }).pipe(
        Effect.mapError((e) => new NotARepository({ cwd, message: `cannot run git in ${cwd}: ${e.message}` })),
        Effect.flatMap((r) => {
          const out = text(r.stdout).trim();
          return r.status === 0 && out ? Effect.succeed(path.resolve(cwd, out)) : Effect.fail(notRepo);
        }),
      );
    };

    return GitService.of({ runBytes, run, output, blobAt, repoRoot });
  }),
);
