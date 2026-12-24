import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { Effect, Schema, Option } from "effect";
import { coverage, requirements, Sha } from "./review.ts";
import { CheckReviewClearance } from "./contract.ts";

const run = promisify(execFile);
const Pull = Schema.Struct({
  state: Schema.Literal("open"),
  head: Schema.Struct({ sha: Sha }),
  base: Schema.Struct({ ref: Schema.NonEmptyString }),
});
const Ref = Schema.Struct({ object: Schema.Struct({ sha: Sha }) });
const Compare = Schema.Struct({ merge_base_commit: Schema.Struct({ sha: Sha }) });
const Policy = Schema.Struct({
  type: Schema.Literal("file"),
  encoding: Schema.Literal("base64"),
  content: Schema.NonEmptyString,
});

export const CheckReviewClearanceLive = CheckReviewClearance.live(
  Effect.succeed(
    ({ repository, pullRequest, receipts = [], complete = false, requirePair = false }) => {
      const url = "https://github.com/" + repository + "/pull/" + pullRequest;
      const unknown = (reason: string) => ({
        status: "unknown" as const,
        reason,
        pullRequest: url,
        revision: null,
        policy: null,
        reviews: [],
      });
      return Effect.promise(async (signal) => {
        const get = async <A, I>(path: string, schema: Schema.Codec<A, I>) => {
          const response = await run(
            "gh",
            [
              "api",
              "--hostname",
              "github.com",
              "--method",
              "GET",
              "repos/" + repository + "/" + path,
            ],
            { signal, timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
          ).catch(() => null);
          return (
            response &&
            Schema.decodeUnknownOption(Schema.fromJsonString(schema))(response.stdout).pipe(
              Option.getOrNull,
            )
          );
        };
        const snapshot = async () => {
          const pr = await get("pulls/" + pullRequest, Pull);
          if (!pr) return null;
          const target = pr.base.ref;
          const ref = await get(
            "git/ref/heads/" + target.split("/").map(encodeURIComponent).join("/"),
            Ref,
          );
          if (!ref) return null;
          return { head: pr.head.sha, target, targetCommit: ref.object.sha };
        };
        const before = await snapshot();
        if (!before) return unknown("Cannot read open PR or target ref.");
        const [compare, file] = await Promise.all([
          get("compare/" + before.targetCommit + "..." + before.head + "?per_page=1", Compare),
          get("contents/AGENTS.md?ref=" + before.targetCommit, Policy),
        ]);
        if (!compare || !file) return unknown("Cannot read merge base or target policy.");
        const after = await snapshot();
        if (!after) return unknown("Cannot recheck open PR or target ref.");
        if (
          before.head !== after.head ||
          before.target !== after.target ||
          before.targetCommit !== after.targetCommit
        )
          return unknown("The PR or its target moved during inspection. Retry.");
        const revision = { ...before, mergeBase: compare.merge_base_commit.sha };
        const policy =
          "https://github.com/" + repository + "/blob/" + before.targetCommit + "/AGENTS.md";
        const digest = createHash("sha256")
          .update(Buffer.from(file.content, "base64"))
          .digest("hex");
        const required = requirements(digest, requirePair);
        if (!required)
          return {
            ...unknown("Unrecognised repository policy. Read the pinned instructions."),
            revision,
            policy,
          };
        return {
          pullRequest: url,
          revision,
          policy,
          ...coverage(required, revision, url, receipts, complete),
        };
      });
    },
  ),
);
