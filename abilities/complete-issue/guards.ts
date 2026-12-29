import { Effect, Schema } from "effect";
import type { accountFor } from "../_subspace/client.ts";
import { githubRead } from "../_subspace/github.ts";
import { sameEvidence, evidencePin } from "../check-delivery-readiness/contract.ts";
import { Evidence, Issue, forPullRequest } from "../check-delivery-readiness/tracker.ts";
import { Pull, targetRef, pullDigest } from "../check-delivery-readiness/checks.ts";
import { SubspaceIssue } from "../_subspace/schemas.ts";
import { State, Todo, type Proposal, type Step } from "./contract.ts";
import { fingerprint, type Gate, type Input, type Item } from "./plan.ts";

export const Detail = Schema.Struct({
  ...Issue.fields,
  ...SubspaceIssue.fields,
  state: State,
  todos: Schema.Array(Todo),
});
type Account = ReturnType<typeof accountFor>;
type Preview = typeof Proposal.Type;
export const readEvidence = Effect.fn(function* (account: Account, path: string, preview: Preview) {
  const { evidence: expected, pullRequest, head } = preview;
  const records = yield* account.pinnedGet(preview, path + "/evidence", Evidence, { limit: "100" });
  const entries = forPullRequest(records, pullRequest);
  const entry = entries[0];
  if (records.nextCursor || entries.length !== 1 || !entry || entry.commitSha !== head) return null;
  if (
    expected &&
    ((expected.previous && expected.previous.id !== entry.id) ||
      entry.title !== expected.title ||
      entry.note !== expected.note ||
      fingerprint(entry.media.map((m) => m.sha256).sort()) !==
        fingerprint(expected.cards.map((c) => c.sha256).sort()))
  )
    return null;
  return evidencePin(entry);
});

export function current(account: Account, path: string, preview: Preview, closed = false) {
  return account.pinnedGet(preview, path, Detail).pipe(
    Effect.filterOrFail(
      (row) =>
        row.identifier === preview.issue &&
        row.type === "issue" &&
        !row.archivedAt &&
        !row.blocked &&
        row.humanApproval?.allMet !== false &&
        row.version === preview.version + Number(closed) &&
        (!closed || (row.state.id === preview.closeAs?.id && row.state.type === "completed")),
      () => ({ reason: "Account, approvals or issue changed." }),
    ),
  );
}

// Issue PATCH cannot atomically lock GitHub or independently versioned tracker rows.
// Bracket the write, require its own returned to-do snapshot, and never retry a discrepancy.
export function closingChecks(
  account: Account,
  path: string,
  preview: Preview,
  delivery: Input["delivery"],
  list: readonly Item[],
  gate: Gate,
) {
  const expected = list.map((t) => (t.done ? t : { ...t, done: true, version: t.version + 1 }));
  const done = (row: typeof Detail.Type) => {
    const byId = new Map(row.todos.map((t) => [t.id, t]));
    return (
      row.todoCounts.total === expected.length &&
      row.todoCounts.done === expected.length &&
      byId.size === expected.length &&
      expected.every((t) => {
        const saved = byId.get(t.id);
        return saved?.done && saved.version === t.version && saved.text === t.text;
      })
    );
  };
  const revisionCheck = Effect.gen(function* () {
    const revision = gate.review.revision;
    if (!revision) return yield* Effect.fail({ reason: "Missing target revision." });
    const { repository, pullRequest } = delivery.review;
    const [pr, ref] = yield* Effect.promise((signal) => {
      const { get } = githubRead(repository, signal);
      return Promise.all([
        get("pulls/" + pullRequest, Pull, "full"),
        targetRef(get, revision.target),
      ]);
    });
    if (!pr || pullDigest(pr) !== gate.pullDigest || ref?.object.sha !== revision.targetCommit)
      return yield* Effect.fail({ reason: "The PR or its target revision changed." });
  });
  const verify = (closed: boolean, pin: Gate["evidence"]) =>
    Effect.gen(function* () {
      const [row, entry] = yield* Effect.all(
        [
          current(account, path, preview, closed),
          readEvidence(account, path, preview),
          revisionCheck,
        ],
        { concurrency: 3 },
      );
      if (!done(row) || !entry || !sameEvidence(entry, pin))
        return yield* Effect.fail({
          reason:
            "To-dos, evidence or PR changed. Inspect the issue and current PR before continuing.",
        });
    });
  return { done, verify, revisionCheck };
}

export type Outcome = typeof Step.Type;
export function runStep<A, E extends { _tag: string; refused?: boolean }, F>(
  steps: Outcome[],
  action: Outcome["action"],
  write: Effect.Effect<A, E>,
  saved: (value: A) => boolean,
  observe: Effect.Effect<boolean, F>,
) {
  return Effect.gen(function* () {
    const result = yield* Effect.result(write);
    if (result._tag === "Success" && saved(result.success)) {
      steps.push({ action, status: "done" });
      return true;
    }
    if (
      result._tag === "Failure" &&
      (result.failure._tag === "SubspaceRefused" || result.failure.refused === true)
    ) {
      steps.push({ action, status: "refused" });
      return false;
    }
    const observed = yield* Effect.result(observe);
    steps.push({
      action,
      status: observed._tag === "Success" && observed.success ? "observed" : "uncertain",
    });
    return false;
  });
}
