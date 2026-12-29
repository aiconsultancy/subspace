import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Effect, Schema } from "effect";
import { BranchUnavailable, CheckSubspaceBranch, Revision } from "./contract.ts";

const execute = promisify(execFile);
const git = (...args: string[]) =>
  Effect.tryPromise({
    try: (signal) => execute("git", args, { signal, timeout: 30_000 }),
    catch: () => new BranchUnavailable({ operation: args[0] }),
  }).pipe(Effect.map(({ stdout }) => stdout));

const revision = Effect.gen(function* () {
  const branch = (yield* git("symbolic-ref", "--quiet", "HEAD")).trimEnd();
  const head = (yield* git("rev-parse", "--verify", "HEAD")).trim();
  const base = (yield* git("merge-base", "refs/remotes/origin/main", head)).trim();
  const commits = yield* Schema.decodeUnknownEffect(Revision)({ base, head }).pipe(
    Effect.mapError(() => new BranchUnavailable({ operation: "resolve revision" })),
  );
  return { ...commits, branch };
});

const dirty = git("status", "--porcelain=v1", "--untracked-files=normal").pipe(
  Effect.map((output) => output !== ""),
);

export const CheckSubspaceBranchLive = CheckSubspaceBranch.live(
  Effect.succeed(
    Effect.fn("check-subspace-branch")(function* ({ approval }) {
      if ((yield* git("rev-parse", "--show-prefix")).trim() !== "") {
        return yield* new BranchUnavailable({ operation: "run from repository root" });
      }
      const { base, head, branch } = yield* revision;
      const diff = yield* git("diff", "--no-ext-diff", "--no-textconv", "--name-only", "--no-renames", "-z", base, head, "--");
      const files = diff.split("\0").filter(Boolean);
      const command = ["prek", "run", "--stage", "pre-push", "--from-ref", base, "--to-ref", head];
      const result = { base, head, files, command };
      if (yield* dirty) return { ...result, status: "dirty" as const };
      if (approval && (approval.base !== base || approval.head !== head)) {
        return { ...result, status: "stale" as const };
      }
      if (!files.length) return { ...result, status: "empty" as const };
      if (!approval) return { ...result, status: "preview" as const };
      // Keep hook output out of Suco's run history. It can contain private paths.
      const passed = yield* Effect.tryPromise({
        try: (signal) => execute("prek", command.slice(1), {
          signal, timeout: 3_600_000, maxBuffer: 32 * 1024 * 1024,
          env: { ...process.env, SKIP: "", PREK_SKIP: "", PRE_COMMIT_REMOTE_BRANCH: branch },
        }),
        catch: () => new BranchUnavailable({ operation: "pre-push" }),
      }).pipe(Effect.isSuccess);
      const current = yield* revision;
      if (current.branch !== branch || current.base !== base || current.head !== head || (yield* dirty)) {
        return { ...result, status: "stale" as const };
      }
      return { ...result, status: passed ? "passed" as const : "failed" as const };
    }),
  ),
);
