import { and, getColumns } from "drizzle-orm";
import { inboxNotice } from "../../notification-types";
import type { IssueActivityPublisher } from "../issue-activity/sqlite";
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
  readableIssueExistsSqlite,
  readableProjectIdsSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import { readableDocumentExists } from "../documents/access";
import type { NotificationReads, NotificationStore, NotificationWrites } from "./contract";
import { inboxQueries, subscriberQuery, writeSubscription } from "./query";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];
type Reader = Pick<SqliteDatabase, "select">;

const inbox = inboxQueries(
  issueNotifications,
  users,
  readableProjectIdsSqlite,
  readableIssueExistsSqlite,
  readableDocumentExists.sqlite,
);
const item = {
  ...getColumns(issueNotifications),
  actorKind: inbox.actorKind,
  recordIdentifier: inbox.recordIdentifier,
};

function readsSqlite(db: Reader): NotificationReads {
  return {
    scope: (actor) => sqliteInitiativeAuthorisation(db).scoped(actor),
    selectInbox: (actor, policy, filters, limit, after) =>
      db
        .select({ ...item, issueId: inbox.visibleIssueId(actor, policy) })
        .from(issueNotifications)
        .where(
          and(
            inbox.matches(actor, policy, filters, Boolean(filters.unreadOnly)),
            after && inbox.after(after),
          ),
        )
        .orderBy(...inbox.order)
        .limit(limit),
    unreadCounts: (actor, policy, filters) =>
      db
        .select(inbox.counts)
        .from(issueNotifications)
        .where(inbox.matches(actor, policy, filters, true))
        .groupBy(...inbox.groups)
        .orderBy(...inbox.groups),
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

function writesSqlite(tx: SqliteTransaction, publish: IssueActivityPublisher): NotificationWrites {
  return {
    ...readsSqlite(tx),
    // BEGIN IMMEDIATE already holds the organisation's write lock for the whole transaction.
    guardAccess: () => Effect.void,
    currentScopedActor: (actor) => sqliteInitiativeAuthorisation(tx).currentScopedActor(actor),
    lockInboxItem: (actor, id, policy) =>
      tx
        .select({ ...item, issueId: inbox.visibleIssueId(actor, policy) })
        .from(issueNotifications)
        .where(inbox.visible(actor, policy, id))
        .pipe(Effect.map(([row]) => row)),
    setReadAt: (actor, id, readAt) =>
      tx
        .run(inbox.setReadAt(actor, id, readAt))
        .pipe(Effect.andThen(publish(inboxNotice(actor.organisationId, actor.id)))),
    markAllRead: (actor, policy, filters) =>
      tx
        .update(issueNotifications)
        .set({ readAt: epochMilliseconds })
        .where(inbox.matches(actor, policy, filters, true))
        .returning({ projectId: issueNotifications.projectId })
        .pipe(
          Effect.tap((rows) =>
            rows.length ? publish(inboxNotice(actor.organisationId, actor.id)) : Effect.void,
          ),
        ),
    subscribe: (actor, issueId, subscribed) =>
      writeSubscription(
        (statement) => tx.all(statement),
        issueSubscriptions,
        issueSubscriptions.issueId,
        actor,
        issueId,
        subscribed,
      ),
    audit: (actor, fields) => recordAuditSqlite(tx, actor, fields),
  };
}

export function sqliteNotificationStore(
  db: SqliteDatabase,
  publish: IssueActivityPublisher = () => Effect.void,
): NotificationStore {
  return {
    ...readsSqlite(db),
    transaction: (work) => db.transaction((tx) => work(writesSqlite(tx, publish))),
  };
}
