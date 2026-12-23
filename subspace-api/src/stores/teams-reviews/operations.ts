import { createHash } from "node:crypto";
import { receiptStore } from "./receipts";
import { Effect } from "effect";
import { onBackend } from "../../db/selected";
import type { Member } from "../../identity";
import { lockInitiativeWrites } from "../../organisation-lock";
import { problem } from "../../problems";
import type { TeamsRelay } from "../../teams-design-config";
import { postgresRows, sqliteRows } from "../fleet-reads/queries";
import { authorityPostgres, authoritySqlite } from "./authority";
import { loadScreenshots, readsPostgres, readsSqlite } from "./reads";
import { type TeamsReply, votePostgres, voteSqlite } from "./reply";

type Relay = NonNullable<TeamsRelay>;
type Store = {
  authority: ReturnType<typeof authorityPostgres>;
  reads: ReturnType<typeof readsPostgres>;
  rows: ReturnType<typeof postgresRows>;
  vote: (member: Member, reply: TeamsReply) => ReturnType<typeof votePostgres>;
};
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const stale = () => Effect.fail(problem(409, "This Teams review is no longer available."));

export function withReview<A, E, R>(
  { target }: Relay,
  use: (store: Store) => Effect.Effect<A, E, R>,
) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        Effect.andThen(lockInitiativeWrites(tx, target.organisationId), () =>
          use({
            authority: authorityPostgres(tx),
            reads: readsPostgres(tx, target),
            rows: postgresRows(tx),
            vote: (member, reply) => votePostgres(tx, member, reply),
          }),
        ),
      ),
    sqlite: (activity) =>
      activity.withIssueActivity((tx, append) =>
        use({
          authority: authoritySqlite(tx),
          reads: readsSqlite(tx, target),
          rows: sqliteRows(tx),
          vote: (member, reply) =>
            voteSqlite(tx, append, activity.publishAfterCommit, member, reply),
        }),
      ),
  });
}

export function listReviews(relay: Relay, offset: number) {
  return withReview(relay, (store) =>
    Effect.andThen(store.authority.check(relay.target), () => store.reads.list(offset)),
  );
}

function evidenceKey({ target }: Relay, id: string, version: number) {
  return hash(["evidence", target, id, version]);
}

// Do not hold database locks during object storage I/O. Recheck access and the
// ordered image identities, lengths and digests before releasing the bytes.
export function reviewEvidence(relay: Relay, id: string, version: number) {
  const { target } = relay;
  return Effect.gen(function* () {
    const view = yield* withReview(relay, (store) =>
      Effect.andThen(store.authority.check(target), () => store.reads.metadata(id, version)),
    );
    const screenshots = yield* loadScreenshots(target.organisationId, view.files);
    yield* withReview(relay, (store) =>
      Effect.gen(function* () {
        yield* store.authority.check(target);
        const current = yield* store.reads.metadata(id, version);
        const digest = hash(view);
        if (hash(current) !== digest) return yield* stale();
        yield* receiptStore(store.rows, target.organisationId).pinEvidence(
          evidenceKey(relay, id, version),
          id,
          digest,
        );
      }),
    );
    return { screenshots };
  });
}

export function recordReply(relay: Relay, reply: TeamsReply) {
  const { target, source } = relay;
  return withReview(relay, (store) =>
    Effect.gen(function* () {
      const age = Date.now() - reply.observedAt * 1000;
      if (
        reply.tenantId !== target.tenantId ||
        reply.projectId !== target.projectId ||
        reply.conversationId !== target.conversationId ||
        age > 300000 ||
        age < -30000
      )
        return yield* Effect.fail(problem(403, "Teams reply unavailable."));
      const member = yield* store.authority.reviewer(target, reply.approverObjectId, source);
      const key = hash(["reply", target.tenantId, target.conversationId, reply.replyMessageId]);
      const receipts = receiptStore(store.rows, target.organisationId);
      yield* receipts.claimReply(key, reply, hash(reply));
      const view = yield* store.reads.metadata(reply.decisionId, reply.decisionVersion);
      yield* receipts.verifyEvidence(
        evidenceKey(relay, reply.decisionId, reply.decisionVersion),
        hash(view),
      );
      if (view.documentId !== reply.documentId || view.designRevision !== reply.designRevision)
        return yield* stale();
      yield* store.vote(member, reply);
    }),
  );
}
