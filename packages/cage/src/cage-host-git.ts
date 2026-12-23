import { Effect, type Scope } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal, type Refusal } from "#core/refusal.js";
import fs from "node:fs";
import path from "node:path";
import { GitService, ProcService } from "#git/services.js";

/** Set by the launcher only in the host wrapper's environment. */
export const CAGE_HOST_STATE_ENV = "GANTRY_CAGE_HOST_STATE";

interface HostGitContext {
  root: string;
  stateDir: string;
  gitDir: string;
  indexFile: string;
  commonDir: string;
  worktreeGitDir: string;
  hooksDir: string;
}

function inside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

function identityPath(value: unknown): string {
  if (typeof value !== "string" || !path.isAbsolute(value) || path.normalize(value) !== value || value.includes("\0")) {
    throw new Error("cage: host Git identity requires normalized absolute paths");
  }
  return value;
}

/** The launcher supplies and protects this directory across runs, including during recovery. */
export function trustedCageGit(cwd: string): HostGitContext | null {
  const configured = process.env[CAGE_HOST_STATE_ENV];
  if (configured === undefined) return null;
  if (process.platform !== "linux") throw new Error("cage: host Git isolation requires Linux");
  const stateDir = identityPath(configured);
  const st = fs.statSync(stateDir);
  if (fs.realpathSync(stateDir) !== stateDir || !st.isDirectory() || st.uid !== process.geteuid!() || (st.mode & 0o077) !== 0) {
    throw new Error("cage: host state must be a private directory owned by the host wrapper");
  }
  const identity = path.join(stateDir, "identity.json");
  if (!fs.lstatSync(identity).isFile()) throw new Error("cage: expected regular host identity file");
  const record = JSON.parse(fs.readFileSync(identity, "utf8")) as Record<string, unknown>;
  const root = identityPath(record.root);
  const commonDir = identityPath(record.commonDir);
  const worktreeGitDir = identityPath(record.worktreeGitDir);
  const hooksDir = identityPath(record.hooksDir);
  if (!inside(root, fs.realpathSync(cwd)) || fs.realpathSync(root) !== root ||
      [root, commonDir, worktreeGitDir, hooksDir].some(dir => inside(dir, stateDir) || inside(stateDir, dir))) {
    throw new Error("cage: the worktree and its Git paths must be separate from host state");
  }
  const gitDir = path.join(stateDir, "git");
  if (!fs.lstatSync(gitDir).isDirectory()) throw new Error("cage: missing private Git directory");
  return { root, stateDir, gitDir, indexFile: path.join(gitDir, "index"), commonDir, worktreeGitDir, hooksDir };
}

/** Read the reviewed config blob directly, without transforming bytes through worktree attributes. */
export function hostCageConfigCommitted(host: HostGitContext, filename: string, contents: Buffer): Effect.Effect<boolean | null, never, ProcService> {
  return Effect.flatMap(Effect.service(ProcService), (proc) =>
    proc
      .run("/usr/bin/git", ["--git-dir", host.gitDir, "cat-file", "blob", "HEAD:" + filename], {
        cwd: host.stateDir,
        env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1" },
        // spawnSync's default: a larger blob read as "not on record", as before.
        maxBuffer: 1024 * 1024,
      })
      .pipe(
        Effect.map((r) => (r.status === 0 ? Buffer.from(r.stdout).equals(contents) : null)),
        // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a git that cannot run reads as unknown (null), as a spawnSync error did
        Effect.catch(() => Effect.succeed(null)),
      ),
  );
}

/**
 * Serialize startup, recovery and shutdown: the exclusive host-state lock, held for the scope. Linux releases the
 * inherited open-file-description lock on process exit; the scope closes the fd.
 */
export function hostCageLock(cwd: string): Effect.Effect<void, Refusal, ProcService | Scope.Scope> {
  return Effect.gen(function* () {
    const host = trustedCageGit(cwd);
    if (!host) return;
    const fd = yield* Effect.acquireRelease(
      Effect.sync(() => fs.openSync(path.join(host.stateDir, "session.lock"), fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600)),
      (held) => Effect.sync(() => fs.closeSync(held)),
    );
    const proc = yield* Effect.service(ProcService);
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a flock that cannot run is the defect it was (the thrown spawn error)
    const status = yield* Effect.orDie(
      Effect.scoped(Effect.flatMap(proc.spawnScoped("/usr/bin/flock", ["--exclusive", "--nonblock", "3"], { stdio: ["ignore", "ignore", "pipe"], fds: [fd], group: false }), (h) => h.exit)),
    );
    if (status === 1) return yield* Effect.fail(refusal(GXT_ERROR.CAGE_SESSION_ACTIVE,
      "cage: another session holds the host state lock", { hint: "Finish the active cage session before retrying.", exitCode: 2 }));
    if (status !== 0) return yield* Effect.die(new Error("cage: cannot acquire exclusive host state lock"));
  });
}

/** A git run in `root`; one that git could not start or that broke is a failed run, its reason in `stderr`. */
export const cageGit = (root: string, args: readonly string[]): Effect.Effect<{ ok: boolean; status: number | null; stdout: string; stderr: string }, never, GitService> =>
  Effect.flatMap(Effect.service(GitService), (g) =>
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a broken git run is a failed run, as gitRun reported it
    Effect.catch(g.run(root, args), (e) => Effect.succeed({ ok: false, status: null, stdout: "", stderr: e.message })),
  );
