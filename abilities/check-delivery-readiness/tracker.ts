import { Effect, Schema } from "effect";
import { type accountFor } from "../_subspace/client.ts";
import { block, type Blocker } from "./contract.ts";
import { pageOf } from "../_subspace/schemas.ts";

export const Issue = Schema.Struct({
  identifier: Schema.String,
  type: Schema.String,
  archivedAt: Schema.NullOr(Schema.String),
  blocked: Schema.Boolean,
  state: Schema.Struct({ type: Schema.String }),
  todoCounts: Schema.Struct({ total: Schema.Int, done: Schema.Int }),
  humanApproval: Schema.optionalKey(Schema.NullOr(Schema.Struct({ allMet: Schema.Boolean }))),
});
const Reviews = Schema.Struct({
  kind: Schema.Literal("general"),
  subject: Schema.String,
  revision: Schema.String,
  allMet: Schema.Boolean,
});
export const Evidence = pageOf(
  Schema.Struct({
    id: Schema.String,
    title: Schema.String,
    version: Schema.Int,
    mediaRevision: Schema.Int,
    pullRequestUrl: Schema.NullOr(Schema.String),
    commitSha: Schema.NullOr(Schema.String),
    note: Schema.NullOr(Schema.String),
    media: Schema.Array(Schema.Struct({ sha256: Schema.String })),
  }),
);
export const forPullRequest = (page: typeof Evidence.Type, url: string) =>
  page.items.filter((entry) => entry.pullRequestUrl?.toLowerCase() === url.toLowerCase());
export const tracker = Effect.fn(function* (
  get: ReturnType<typeof accountFor>["get"],
  issue: string,
  url: string,
  head: string,
) {
  const path = "/issues/" + encodeURIComponent(issue);
  const blockers: Blocker[] = [];
  const [detail, reviews, page] = yield* Effect.all(
    [
      Effect.option(get(path, Issue)),
      Effect.option(
        get(path + "/review-status", Reviews, { kind: "general", subject: url, revision: head }),
      ),
      Effect.option(get(path + "/evidence", Evidence, { limit: "100" })),
    ],
    { concurrency: 3 },
  );
  if (detail._tag === "None") blockers.push(block("Connect to Subspace and verify issue access."));
  else {
    const item = detail.value;
    if (
      item.identifier !== issue ||
      item.type !== "issue" ||
      item.archivedAt ||
      ["canceled", "duplicate"].includes(item.state.type)
    )
      blockers.push(block("Select a current open issue by its canonical key."));
    else if (item.state.type === "completed")
      blockers.push({
        ...block("Select a current open issue by its canonical key."),
        code: "issueCompleted",
      });
    if (item.blocked) blockers.push(block("Resolve the issue's blocking dependencies."));
    if (item.todoCounts.done !== item.todoCounts.total)
      blockers.push({ repair: "todos", message: "Finish outstanding issue to-dos." });
    if (item.humanApproval?.allMet === false)
      blockers.push(block("Obtain outstanding human approvals."));
  }
  if (
    reviews._tag === "None" ||
    reviews.value.subject !== url ||
    reviews.value.revision !== head ||
    !reviews.value.allMet
  )
    blockers.push(block("Verify required Subspace general reviews for this PR URL and head."));
  const entries = page._tag === "Some" ? forPullRequest(page.value, url) : [];
  if (page._tag === "None" || page.value.nextCursor !== null)
    blockers.push(
      block("Inspect the complete evidence list. The first page was unavailable or incomplete."),
    );
  else if (entries.length !== 1)
    blockers.push({
      repair: entries.length ? null : "evidence",
      message: "Keep exactly one evidence entry for this PR on the issue.",
    });
  const entry = entries.length === 1 ? entries[0] : undefined;
  if (entry && entry.commitSha !== head)
    blockers.push({ repair: "evidence", message: "Update stale evidence to the current PR head." });
  if (entry && !entry.note?.trim())
    blockers.push({
      repair: "evidence",
      message: "Record the checks and results in the evidence note.",
    });
  return { blockers, entry };
});
