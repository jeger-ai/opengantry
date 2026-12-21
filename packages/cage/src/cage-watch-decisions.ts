// MSN-0470 (#400 S4.3a): the decision engine's steps are Effects over the Effect snapshot, diff and revert; the sync
// names stay as bridges for the tests.
import { Effect } from "effect";
import crypto from "node:crypto";
import path from "node:path";
import type { Refusal } from "#core/refusal.js";
import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { FsFailed, type FsError } from "#git/services.js";
import type { CageJournal } from "./cage-journal.js";
import type { CageScopeIo } from "./cage-scope.js";
import { resolveCageChangesEffect, type CageResolvedChange } from "./cage-revert.js";
import type { CagePlan, CageRuleId } from "./cage-rules.js";
import {
  diffCageSnapshotsEffect,
  readCagePinnedFile,
  takeCageSnapshotEffect,
  type CageChange,
  type CageEntry,
  type CageSnapshot,
  type CageSnapshotOptions,
} from "./cage-snapshot.js";
import type { CageSessionLog } from "./cage-watch.js";

/** Seconds before an unanswered protected change is rejected (restored). */
export const CAGE_DEFAULT_DECISION_TIMEOUT_S = 20;
/** Rejections (incl. timeouts) of one path before watch restores it without asking for the rest of the session. */
export const CAGE_WATCH_REJECT_LIMIT = 3;

export type CageDecisionOutcome = "accepted" | "rejected" | "timed_out" | "auto_restored" | "restored_at_exit";

/** One decided change; digest-only (the sha256 of the content decided on, never the content). */
export interface CageDecision {
  path: string;
  rule: CageRuleId;
  kind: CageChange["kind"];
  outcome: CageDecisionOutcome;
  sha256_after: string | null;
  /** Set when the restore this outcome called for failed; the change is then still on disk. */
  error_code: string | null;
}

/** What a desktop notification and the terminal prompt may carry: path, rule and kind only. */
export interface CageDecisionAlert {
  path: string;
  rule: CageRuleId;
  kind: CageChange["kind"];
}

interface Pending {
  abs: string;
  rel: string;
  rule: CageRuleId;
  kind: CageChange["kind"];
  /** Current content hash (null when deleted); updated every tick while pending. */
  sha: string | null;
  /** The hash the operator was shown; accept applies only while the file still has it. */
  shownSha: string | null | undefined;
  deadline: number;
}

export interface CageDecisionEngineInput {
  plan: CagePlan;
  baseline: CageSnapshot;
  snapshotOptions: CageSnapshotOptions;
  decisionTimeoutMs: number;
  log: CageSessionLog;
  journal: Pick<CageJournal, "replaceBaseline">;
  now: () => number;
  /** Prompt and status lines for the watch terminal. */
  say: (line: string) => void;
  /** Best-effort desktop alert; informational only, it can never answer. */
  notify: (alert: CageDecisionAlert) => void;
  bell: () => void;
}

export interface CageDecisionSummary {
  decisions: CageDecision[];
  /** Report-mode changes seen (lockfiles, `.cage.yaml` report entries): logged, never prompted, kept. */
  kept: { path: string; rule: CageRuleId; kind: CageChange["kind"] }[];
  contested: string[];
}

function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 12) : "deleted";
}

/** One engine step: the snapshot may refuse (a scope step), the log and the journal may fail to write. */
export type CageDecisionStep<A> = Effect.Effect<A, Refusal | FsError, CageScopeIo>;

function sha256Hex(b: Uint8Array): string {
  return crypto.createHash("sha256").update(b).digest("hex");
}

/**
 * Human-in-the-loop decisions for `gantry cage watch` (MSN-0268). Every revert-rule change becomes a pending
 * decision answered only through {@link CageDecisionEngine.answer}, which the CLI feeds from the watch
 * process's own terminal. Accept keeps the change and moves the baseline, but only for the content hash the
 * operator was shown; reject, the timeout and shutdown restore from the baseline.
 */
export class CageDecisionEngine {
  private readonly pending = new Map<string, Pending>();
  private readonly rejects = new Map<string, number>();
  /** abs -> rel of paths restored without asking after repeated rejections. */
  private readonly contested = new Map<string, string>();
  private readonly decisions: CageDecision[] = [];
  private readonly kept = new Map<string, { path: string; rule: CageRuleId; kind: CageChange["kind"]; sha: string | null }>();

  constructor(private readonly input: CageDecisionEngineInput) {}

  /** Paths waiting for an answer, oldest first. */
  pendingPaths(): string[] {
    return [...this.pending.values()].map((p) => p.rel);
  }

  /** Re-snapshot, queue new changes, expire overdue decisions, and prompt for the oldest one. */
  tickEffect(): CageDecisionStep<void> {
    return Effect.gen({ self: this }, function* () {
      const changes = yield* this.currentChanges();
      const changed = new Set(changes.map((c) => c.abs));
      for (const p of [...this.pending.values()]) {
        if (!changed.has(p.abs)) yield* this.drop(p, "resolved");
      }
      for (const c of changes) yield* this.observe(c);
      for (const p of [...this.pending.values()]) {
        if (this.input.now() >= p.deadline) yield* this.restore(p, "timed_out");
      }
      this.promptHead();
    });
  }

  /** A key from the watch terminal: `a` accepts and `r` rejects the oldest pending decision. */
  answerEffect(key: string): CageDecisionStep<void> {
    return Effect.gen({ self: this }, function* () {
      const head = this.pending.values().next().value;
      if (!head) return;
      if (key === "r") yield* this.restore(head, "rejected");
      else if (key === "a") yield* this.accept(head);
      this.promptHead();
    });
  }

  /** Shutdown: reject every pending decision, then restore whatever else still differs from the baseline. */
  stopEffect(): CageDecisionStep<CageDecisionSummary> {
    return Effect.gen({ self: this }, function* () {
      for (const p of [...this.pending.values()]) yield* this.restore(p, "rejected");
      // A restored .gitignore can un-hide files a scope never saw, so that pass is followed by one more.
      for (let pass = 0; pass < 2; pass += 1) {
        const leftover = (yield* this.currentChanges()).filter((c) => c.mode === "revert");
        const restored: string[] = [];
        for (const c of leftover) if (yield* this.restoreChange(c, "restored_at_exit")) restored.push(c.rel);
        if (!this.input.plan.scope || !restored.some((rel) => path.posix.basename(rel) === ".gitignore")) break;
      }
      return {
        decisions: [...this.decisions],
        kept: [...this.kept.values()].map(({ path, rule, kind }) => ({ path, rule, kind })),
        contested: [...this.contested.values()].sort(),
      };
    });
  }

  /** {@link tickEffect} for the tests. */
  tick(): void {
    runBridgeSync(this.tickEffect(), bridgePlatform());
  }

  /** {@link answerEffect} for the tests. */
  answer(key: string): void {
    runBridgeSync(this.answerEffect(key), bridgePlatform());
  }

  /** {@link stopEffect} for the tests. */
  stop(): CageDecisionSummary {
    return runBridgeSync(this.stopEffect(), bridgePlatform());
  }

  private currentChanges(): CageDecisionStep<CageChange[]> {
    return Effect.flatMap(takeCageSnapshotEffect(this.input.plan, { ...this.input.snapshotOptions, keepBytes: false }), (current) =>
      diffCageSnapshotsEffect(this.input.baseline, current),
    );
  }

  private observe(c: CageChange): CageDecisionStep<void> {
    return Effect.gen({ self: this }, function* () {
      const sha = c.after?.sha256 ?? null;
      if (c.mode === "report") {
        if (this.kept.get(c.abs)?.sha !== sha) {
          this.kept.set(c.abs, { path: c.rel, rule: c.rule, kind: c.kind, sha });
          yield* this.input.log.append({ event: "reported", path: c.rel, rule: c.rule, kind: c.kind });
        }
        return;
      }
      if (this.contested.has(c.abs)) {
        if (yield* this.restoreChange(c, "auto_restored")) return;
        // A restore that fails goes back to asking, instead of failing again on every tick.
        this.contested.delete(c.abs);
      }
      const known = this.pending.get(c.abs);
      if (known) {
        // A rewrite while pending updates what accept would keep; it never extends the deadline.
        known.sha = sha;
        known.kind = c.kind;
        return;
      }
      const p: Pending = { abs: c.abs, rel: c.rel, rule: c.rule, kind: c.kind, sha, shownSha: undefined, deadline: this.input.now() + this.input.decisionTimeoutMs };
      this.pending.set(c.abs, p);
      yield* this.input.log.append({ event: "detected", path: p.rel, rule: p.rule, kind: p.kind, sha256_after: sha });
      this.input.bell();
      this.input.notify({ path: p.rel, rule: p.rule, kind: p.kind });
    });
  }

  private promptHead(): void {
    const head = this.pending.values().next().value;
    if (!head || head.shownSha === head.sha) return;
    const changedAgain = head.shownSha !== undefined;
    head.shownSha = head.sha;
    const left = Math.max(0, Math.ceil((head.deadline - this.input.now()) / 1000));
    const lead = changedAgain ? "changed again" : "changed";
    this.input.say(
      `cage watch: ${head.rel} ${lead} (${head.rule}, ${head.kind}, sha256 ${shortSha(head.sha)}). Keep it? [a]ccept / [r]eject; rejected in ${String(left)}s`,
    );
  }

  private accept(p: Pending): CageDecisionStep<void> {
    return Effect.gen({ self: this }, function* () {
      const entry = yield* this.currentEntry(p);
      if (entry === undefined) {
        this.input.say(`cage watch: ${p.rel} changed since you were asked; not accepted`);
        p.shownSha = undefined;
        p.sha = (yield* this.currentChanges()).find((c) => c.abs === p.abs)?.after?.sha256 ?? null;
        return;
      }
      if (entry) this.input.baseline.entries.set(p.abs, entry);
      else this.input.baseline.entries.delete(p.abs);
      yield* this.input.journal.replaceBaseline(this.input.baseline);
      this.pending.delete(p.abs);
      this.decisions.push({ path: p.rel, rule: p.rule, kind: p.kind, outcome: "accepted", sha256_after: p.shownSha ?? null, error_code: null });
      yield* this.input.log.append({ event: "accepted", path: p.rel, rule: p.rule, kind: p.kind, sha256_after: p.shownSha ?? null });
      this.input.say(`cage watch: kept ${p.rel}`);
    });
  }

  /**
   * The new baseline entry for an accept: the file as it is now, with bytes, when it still has the hash the
   * operator was shown; null when the shown state was a deletion and the file is still gone; undefined when
   * the file no longer matches what was shown (or cannot be held), so nothing is accepted.
   */
  private currentEntry(p: Pending): CageDecisionStep<CageEntry | null | undefined> {
    return Effect.gen({ self: this }, function* () {
      const now = (yield* this.currentChanges()).find((c) => c.abs === p.abs);
      const after = now?.after ?? null;
      if (p.shownSha === null) return now && !after ? null : undefined;
      if (!after || after.sha256 !== p.shownSha) return undefined;
      if (after.type === "symlink") return after;
      const max = this.input.snapshotOptions.maxFileBytes;
      const bytes = yield* readCagePinnedFile(p.abs, (file) =>
        file.size > max ? Effect.fail(new FsFailed({ path: p.abs, message: "file exceeds snapshot cap" })) : file.read,
      ).pipe(
        // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a file that cannot be held is not accepted, as the catch was
        Effect.catch(() => Effect.succeed(null)),
      );
      if (!bytes || sha256Hex(bytes) !== p.shownSha || bytes.length > max) return undefined;
      return { ...after, bytes: Buffer.from(bytes) };
    });
  }

  private restore(p: Pending, outcome: "rejected" | "timed_out"): CageDecisionStep<void> {
    return Effect.gen({ self: this }, function* () {
      this.pending.delete(p.abs);
      const change = (yield* this.currentChanges()).find((c) => c.abs === p.abs);
      // Only a restore that took effect counts toward the rejection limit; a failed one is asked again next tick.
      if (change && (yield* this.restoreChange(change, outcome))) yield* this.countRejection(p);
    });
  }

  /** Restore one change from the baseline and record it; false when the restore failed. */
  private restoreChange(c: CageChange, outcome: Exclude<CageDecisionOutcome, "accepted">): CageDecisionStep<boolean> {
    return Effect.gen({ self: this }, function* () {
      const [r] = yield* resolveCageChangesEffect([c], { reportOnly: false });
      if (!r) return false;
      yield* this.record(r, outcome);
      return r.outcome === "reverted" || r.outcome === "removed";
    });
  }

  private countRejection(p: Pending): CageDecisionStep<void> {
    return Effect.gen({ self: this }, function* () {
      const count = (this.rejects.get(p.abs) ?? 0) + 1;
      this.rejects.set(p.abs, count);
      if (count >= CAGE_WATCH_REJECT_LIMIT && !this.contested.has(p.abs)) {
        this.contested.set(p.abs, p.rel);
        yield* this.input.log.append({ event: "contested", path: p.rel, rule: p.rule, rejections: count });
        this.input.say(`cage watch: ${p.rel} rejected ${String(count)} times; further changes are restored without asking`);
      }
    });
  }

  private drop(p: Pending, event: "resolved"): CageDecisionStep<void> {
    this.pending.delete(p.abs);
    return this.input.log.append({ event, path: p.rel, rule: p.rule });
  }

  private record(r: CageResolvedChange, outcome: Exclude<CageDecisionOutcome, "accepted">): CageDecisionStep<void> {
    return Effect.gen({ self: this }, function* () {
      const sha = r.after?.sha256 ?? null;
      const failed = r.outcome !== "reverted" && r.outcome !== "removed";
      const errorCode = failed ? (r.errorCode ?? r.outcome) : null;
      this.decisions.push({ path: r.rel, rule: r.rule, kind: r.kind, outcome, sha256_after: sha, error_code: errorCode });
      yield* this.input.log.append({ event: outcome, path: r.rel, rule: r.rule, kind: r.kind, restore: r.outcome, error_code: r.errorCode });
      const why = outcome.replace(/_/g, " ");
      if (failed) this.input.say(`cage watch: could not restore ${r.rel} (${why}; ${String(errorCode)}); the change is still on disk`);
      else if (outcome !== "restored_at_exit") this.input.say(`cage watch: restored ${r.rel} (${why})`);
    });
  }
}
