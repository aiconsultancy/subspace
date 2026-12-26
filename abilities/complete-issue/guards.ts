import { Effect, Schema } from "effect";
import type { accountFor } from "../_subspace/client.ts";
import { githubRead } from "../_subspace/github.ts";
import { pageOf, SubspaceIssue } from "../_subspace/schemas.ts";
import { State, Todo, type Proposal, type Step } from "./contract.ts";
import { fingerprint, type Gate, type Input, type Item } from "./plan.ts";

export const Detail = Schema.Struct({
  ...SubspaceIssue.fields,
  state: State,
  todos: Schema.Array(Todo),
  archivedAt: Schema.NullOr(Schema.String),
  humanApproval: Schema.optionalKey(Schema.NullOr(Schema.Struct({ allMet: Schema.Boolean }))),
});
const Records = pageOf(
  Schema.Struct({
    id: Schema.String,
    version: Schema.Int,
    mediaRevision: Schema.Int,
    title: Schema.String,
    note: Schema.NullOr(Schema.String),
    pullRequestUrl: Schema.NullOr(Schema.String),
    commitSha: Schema.NullOr(Schema.String),
    media: Schema.Array(Schema.Struct({ sha256: Schema.String })),
  }),
);
type Account = ReturnType<typeof accountFor>;
type Preview = typeof Proposal.Type;
export const readEvidence = Effect.fn(function* (account: Account, path: string, preview: Preview) {
  const { evidence: expected, pullRequest, head } = preview;
  const records = yield* account.get(path + "/evidence", Records, { limit: "100" });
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
    evidenceId: entry.id,
    evidenceVersion: entry.version,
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

type Pin = Pick<Gate, "evidenceId" | "evidenceVersion" | "mediaRevision">;
export const matches = (a: Pin | null, b: Pin) =>
  !!a &&
  a.evidenceId === b.evidenceId &&
  a.evidenceVersion === b.evidenceVersion &&
  a.mediaRevision === b.mediaRevision;

const Pull = Schema.Struct({
  html_url: Schema.String,
  state: Schema.String,
  head: Schema.Struct({ sha: Schema.String }),
  base: Schema.Struct({ ref: Schema.String }),
});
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
  const done = (row: typeof Detail.Type) => fingerprint(row.todos) === fingerprint(expected);
  const { repository, pullRequest } = delivery.review;
  const verify = (closed: boolean) =>
    Effect.gen(function* () {
      const [row, entry, pr] = yield* Effect.all(
        [
          current(account, path, preview, closed),
          readEvidence(account, path, preview),
          Effect.promise((signal) =>
            githubRead(repository, signal).get("pulls/" + pullRequest, Pull),
          ),
        ],
        { concurrency: 3 },
      );
      if (
        !done(row) ||
        !matches(entry, gate) ||
        pr?.html_url !== preview.pullRequest ||
        pr.state !== "open" ||
        pr.head.sha !== preview.head ||
        pr.base.ref !== gate.review.revision?.target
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
