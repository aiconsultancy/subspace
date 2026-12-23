import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { onBackend } from "../../db/selected";
import type { Member } from "../../identity";
import { lockInitiativeWrites } from "../../organisation-lock";
import { problem } from "../../problems";
import type { TeamsRelay } from "../../teams-design-config";
import { postgresRows, sqliteRows } from "../fleet-reads/queries";
import { authorityPostgres, authoritySqlite } from "./authority";
import { readsPostgres, readsSqlite } from "./reads";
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

// Pin the first set of screenshots for each decision version. Never replace a previously issued view.
function snapshot(store: Store, { target }: Relay, id: string, version: number, issue: boolean) {
  return Effect.gen(function* () {
    const current = yield* store.reads.snapshot(id, version);
    const key = hash(["evidence", target, id, version]);
    const digest = hash(current);
    if (issue)
      yield* store.rows(sql`insert into teams_review_receipts (organisation_id,receipt_key,decision_id,digest)
 values (${target.organisationId},${key},${id},${digest}) on conflict do nothing returning receipt_key`);
    const [row] = yield* store.rows(
      sql`select digest from teams_review_receipts where organisation_id=${target.organisationId} and receipt_key=${key}`,
    );
    if (row?.digest !== digest) return yield* stale();
    return current;
  });
}

export function reviewEvidence(relay: Relay, id: string, version: number) {
  return withReview(relay, (store) =>
    Effect.gen(function* () {
      yield* store.authority.check(relay.target);
      const { screenshots } = yield* snapshot(store, relay, id, version, true);
      return { screenshots };
    }),
  );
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
      const [claim] = yield* store.rows(sql`insert into teams_review_receipts
 (organisation_id,receipt_key,decision_id,digest,request_message_id,reply_message_id)
 values (${target.organisationId},${key},${reply.decisionId},${hash(reply)},${reply.requestMessageId},${reply.replyMessageId}) on conflict do nothing returning receipt_key`);
      if (!claim) return yield* stale();
      const view = yield* snapshot(store, relay, reply.decisionId, reply.decisionVersion, false);
      if (view.documentId !== reply.documentId || view.designRevision !== reply.designRevision)
        return yield* stale();
      yield* store.vote(member, reply);
    }),
  );
}
