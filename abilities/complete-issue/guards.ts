import { Effect, Schema } from "effect";
import type { accountFor } from "../_subspace/client.ts";
import { githubRead } from "../_subspace/github.ts";
import { Evidence } from "../check-delivery-readiness/tracker.ts";
import { Pull, targetRef } from "../check-delivery-readiness/checks.ts";
import { SubspaceIssue } from "../_subspace/schemas.ts";
import { State, Todo, type Proposal, type Step } from "./contract.ts";
import { fingerprint, type Gate, type Input, type Item } from "./plan.ts";

export const Detail = Schema.Struct({
  ...SubspaceIssue.fields,
  state: State,
  todos: Schema.Array(Todo),
  archivedAt: Schema.NullOr(Schema.String),
  humanApproval: Schema.optionalKey(Schema.NullOr(Schema.Struct({ allMet: Schema.Boolean }))),
});
type Account = ReturnType<typeof accountFor>;
type Preview = typeof Proposal.Type;
export const readEvidence = Effect.fn(function* (account: Account, path: string, preview: Preview) {
  const { evidence: expected, pullRequest, head } = preview;
  const records = yield* account.get(path + "/evidence", Evidence, { limit: "100" });
  const entries = records.items.filter(
    (e) => e.pullRequestUrl?.toLowerCase() === pullRequest.toLowerCase(),
  );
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
  return {
    id: entry.id,
    version: entry.version,
    mediaRevision: entry.mediaRevision,
  };
});

export function identity(account: Account) {
  return Effect.all([account.me, account.connect], { concurrency: 2 }).pipe(
    Effect.map(([me, connection]) => ({ actor: me.userId, origin: connection.base.origin })),
  );
}

export function current(account: Account, path: string, preview: Preview, closed = false) {
  return Effect.all([identity(account), account.get(path, Detail)], { concurrency: 2 }).pipe(
    Effect.filterOrFail(
      ([me, row]) =>
        me.actor === preview.actor &&
        me.origin === preview.origin &&
        row.identifier === preview.issue &&
        row.type === "issue" &&
        !row.archivedAt &&
        !row.blocked &&
        row.humanApproval?.allMet !== false &&
        row.version === preview.version + Number(closed) &&
        (!closed || row.state.id === preview.closeAs?.id),
      () => ({ reason: "Account, approvals or issue changed." }),
    ),
    Effect.map(([, row]) => row),
  );
}

export const matches = (a: Gate["evidence"], b: Gate["evidence"]) =>
  !!a && !!b && a.id === b.id && a.version === b.version && a.mediaRevision === b.mediaRevision;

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
      byId.size === expected.length &&
      expected.every((t) => {
        const saved = byId.get(t.id);
        return saved?.done && saved.version === t.version && saved.text === t.text;
      })
    );
  };
  const { repository, pullRequest } = delivery.review;
  const verify = (closed: boolean) =>
    Effect.gen(function* () {
      const revision = gate.review.revision;
      if (!revision) return yield* Effect.fail({ reason: "Missing target revision." });
      const [row, entry, [pr, ref]] = yield* Effect.all(
        [
          current(account, path, preview, closed),
          readEvidence(account, path, preview),
          Effect.promise((signal) => {
            const { get } = githubRead(repository, signal);
            return Promise.all([
              get("pulls/" + pullRequest, Pull, "full"),
              targetRef(get, revision.target),
            ]);
          }),
        ],
        { concurrency: 3 },
      );
      if (
        !done(row) ||
        !matches(entry, gate.evidence) ||
        ref?.object.sha !== revision.targetCommit ||
        pr?.html_url !== preview.pullRequest ||
        pr.state !== "open" ||
        pr.head.sha !== preview.head ||
        pr.base.ref !== revision.target
      )
        return yield* Effect.fail({
          reason:
            "To-dos, evidence or PR changed. Inspect the issue and current PR before continuing.",
        });
    });
  return { done, verify };
}

export type Outcome = typeof Step.Type;
export function runStep<A, E extends { _tag: string }, F>(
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
    const index =
      steps.push({
        action,
        status:
          result._tag === "Failure" && result.failure._tag === "SubspaceRefused"
            ? "refused"
            : "uncertain",
      }) - 1;
    if (yield* observe) steps[index] = { action, status: "observed" };
    return false;
  });
}
