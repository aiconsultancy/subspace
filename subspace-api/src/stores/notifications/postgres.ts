import { sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import {
  currentScopedActor,
  readableIssueIds,
  readableProjectIds,
  scopedInitiativePolicy,
} from "../../initiative-policy";
import { lockInitiativeWrites } from "../../organisation-lock";
import { issueNotifications, issueSubscriptions, users } from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import { lookupReadableIssuePostgres } from "../initiative-access/postgres";
import type { NotificationReads, NotificationStore, NotificationWrites } from "./contract";
import { inboxQueries, subscriberQuery, writeSubscription } from "./query";

type Reader = EffectPgDatabase;

const inbox = inboxQueries(issueNotifications, readableProjectIds, readableIssueIds);

function readsPostgres(db: Reader): NotificationReads {
  return {
    scope: (actor) => scopedInitiativePolicy(db, actor),
    selectInbox: (actor, unreadOnly, policy) =>
      db
        .select()
        .from(issueNotifications)
        .where(unreadOnly ? inbox.unread(actor, policy) : inbox.visible(actor, policy)),
    lookupIssue: (actor, policy, reference) =>
      lookupReadableIssuePostgres(db, actor, policy, reference),
    selectSubscribers: (organisationId, issueId) => {
      const { join, where } = subscriberQuery(issueSubscriptions, users, organisationId, issueId);
      return db
        .select({ user: users })
        .from(issueSubscriptions)
        .innerJoin(users, join)
        .where(where)
        .pipe(Effect.map((rows) => rows.map(({ user }) => user)));
    },
  };
}

function writesPostgres(tx: EffectPgDatabase): NotificationWrites {
  return {
    ...readsPostgres(tx),
    lockIssues: (organisationId) => lockInitiativeWrites(tx, organisationId).pipe(Effect.asVoid),
    currentScopedActor: (actor) => currentScopedActor(tx, actor),
    lockInboxItem: (actor, id, policy) =>
      tx
        .select()
        .from(issueNotifications)
        .where(inbox.visible(actor, policy, id))
        .for("update")
        .pipe(Effect.map(([row]) => row)),
    setReadAt: (actor, id, readAt) =>
      tx.execute(inbox.setReadAt(actor, id, readAt), "objects").pipe(Effect.asVoid),
    markAllRead: (actor, policy) =>
      tx
        .update(issueNotifications)
        .set({ readAt: sql`now()` })
        .where(inbox.unread(actor, policy))
        .returning({ projectId: issueNotifications.projectId }),
    subscribe: (actor, issueId, subscribed) =>
      writeSubscription(
        (statement) => tx.execute(statement, "objects"),
        issueSubscriptions,
        actor,
        issueId,
        subscribed,
      ),
    audit: (actor, fields) => recordAuditPostgres(tx, actor, fields),
  };
}

/** The PostgreSQL notification store. Its queries and row locks are the ones the API has always run. */
export function postgresNotificationStore(db: EffectPgDatabase): NotificationStore {
  return {
    ...readsPostgres(db),
    transaction: (work) => db.transaction((tx) => work(writesPostgres(tx))),
  };
}
