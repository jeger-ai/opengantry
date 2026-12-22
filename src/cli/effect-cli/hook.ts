// MSN-0476 (#400 S5.2, I2): `gantry hook <name>`, what the tracked .githooks/* shims call. Git's arguments and stdin
// pass through unchanged; the exit code keeps its meaning (0 allows, non-zero blocks).
import { Command } from "effect/cli";
import { optionalArg, run } from "./command.js";

const hooks = () => import("../commands/hook.js");
const install = () => import("../commands/hooks.js");

const preCommit = Command.make("pre-commit", {}, () => run(false, async () => {
  const h = await hooks();
  return h.pinnedHook("pre-commit", h.runHookPreCommit);
})).pipe(Command.withDescription("TMVC guard on the staged index (blocks when strict is armed), then an advisory contract import scan"));

const prePush = Command.make("pre-push", { remote: optionalArg("remote", "Remote name (passed by git)"), url: optionalArg("url", "Remote URL (passed by git)") }, (o) =>
  run(false, async () => {
    const h = await hooks();
    return h.pinnedHook("pre-push", h.runHookPrePush(o));
  }),
).pipe(Command.withDescription("Reads git's ref lines on stdin; per pushed range: verify --pre-push on changed missions, perimeter advisory, manifest check"));

const postCheckout = Command.make(
  "post-checkout",
  { prev: optionalArg("prev", "Previous HEAD (passed by git)"), next: optionalArg("next", "New HEAD (passed by git)"), flag: optionalArg("flag", "1 for a branch checkout, 0 for a file checkout (passed by git)") },
  (o) =>
    run(false, async () => {
      const h = await hooks();
      return h.pinnedHook("post-checkout", h.runHookPostCheckout(o));
    }),
).pipe(Command.withDescription("Creates EXECUTOR_LOG.md from the template on the first checkout of a feature branch"));

const arm = Command.make("install", {}, () => run(false, async () => (await install()).runHooksInstall())).pipe(Command.withDescription("Arm the strict TMVC pre-commit guard via local git config"));
const disarm = Command.make("uninstall", {}, () => run(false, async () => (await install()).runHooksUninstall())).pipe(Command.withDescription("Clear local gantry.tmvcGuardStrict; leave core.hooksPath unchanged"));
const status = Command.make("status", {}, () => run(false, async () => (await install()).runHooksStatus())).pipe(Command.withDescription("Show whether strict TMVC pre-commit is armed and which hooks path Git uses"));

export const hookCommand = Command.make("hook").pipe(
  Command.withDescription("Git hook entry points; the tracked .githooks/* scripts call these"),
  Command.withSubcommands([preCommit, prePush, postCheckout, arm, disarm, status]),
);
