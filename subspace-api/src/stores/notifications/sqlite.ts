import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import {
  epochMilliseconds,
  issueNotifications,
  issueSubscriptions,
  users,
} from "../../db/sqlite-schema";
import { recordAuditSqlite } from "../audit/sqlite";
import {
  lookupReadableIssueSqlite,
  readableIssueIdsSqlite,
  readableProjectIdsSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import type { NotificationReads, NotificationStore, NotificationWrites } from "./contract";
import { inboxQueries, subscriberQuery, writeSubscription } from "./query";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];
type Reader = Pick<SqliteDatabase, "select">;

const inbox = inboxQueries(issueNotifications, readableProjectIdsSqlite, readableIssueIdsSqlite);

function readsSqlite(db: Reader): NotificationReads {
  return {
    scope: (actor) => sqliteInitiativeAuthorisation(db).scoped(actor),
    selectInbox: (actor, unreadOnly, policy) =>
      db
        .select()
        .from(issueNotifications)
        .where(unreadOnly ? inbox.unread(actor, policy) : inbox.visible(actor, policy)),
    lookupIssue: (actor, policy, reference) =>
      lookupReadableIssueSqlite(db, actor, policy, reference),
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

function writesSqlite(tx: SqliteTransaction): NotificationWrites {
  return {
    ...readsSqlite(tx),
    // BEGIN IMMEDIATE already holds the organisation's write lock for the whole transaction.
    lockIssues: () => Effect.void,
    currentScopedActor: (actor) => sqliteInitiativeAuthorisation(tx).currentScopedActor(actor),
    lockInboxItem: (actor, id, policy) =>
      tx
        .select()
        .from(issueNotifications)
        .where(inbox.visible(actor, policy, id))
        .pipe(Effect.map(([row]) => row)),
    setReadAt: (actor, id, readAt) =>
      tx.run(inbox.setReadAt(actor, id, readAt)).pipe(Effect.asVoid),
    markAllRead: (actor, policy) =>
      tx
        .update(issueNotifications)
        .set({ readAt: epochMilliseconds })
        .where(inbox.unread(actor, policy))
        .returning({ projectId: issueNotifications.projectId }),
    subscribe: (actor, issueId, subscribed) =>
      writeSubscription(
        (statement) => tx.all(statement),
        issueSubscriptions,
        actor,
        issueId,
        subscribed,
      ),
    audit: (actor, fields) => recordAuditSqlite(tx, actor, fields),
  };
}

export function sqliteNotificationStore(db: SqliteDatabase): NotificationStore {
  return {
    ...readsSqlite(db),
    transaction: (work) => db.transaction((tx) => work(writesSqlite(tx))),
  };
}
