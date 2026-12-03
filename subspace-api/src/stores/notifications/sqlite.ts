import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import {
  epochMilliseconds,
  issueNotifications,
  issueSubscriptions,
  users,
} from "../../db/sqlite-schema";
import type { AuditActor } from "../audit/contract";
import { recordAuditSqlite } from "../audit/sqlite";
import {
  lookupReadableIssueSqlite,
  readableIssueIdsSqlite,
  readableProjectIdsSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import type { InitiativePolicy } from "../initiative-access/policy";
import type { NotificationReads, NotificationStore, NotificationWrites } from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];
type Reader = Pick<SqliteDatabase, "select">;

const inbox = (actor: AuditActor, id?: string) =>
  and(
    eq(issueNotifications.organisationId, actor.organisationId),
    eq(issueNotifications.userId, actor.id),
    id ? eq(issueNotifications.id, id.toLowerCase()) : undefined,
  );

/** The notifications the caller's scope shows: those in readable projects and on readable issues. */
const visibleTo = (db: Reader, actor: AuditActor, policy: InitiativePolicy | null) =>
  policy
    ? and(
        inArray(issueNotifications.projectId, readableProjectIdsSqlite(db, actor, policy)),
        inArray(issueNotifications.issueId, readableIssueIdsSqlite(db, actor, policy)),
      )
    : undefined;

function readsSqlite(db: Reader): NotificationReads {
  return {
    scope: (actor) => sqliteInitiativeAuthorisation(db).scoped(actor),
    selectInbox: (actor, unreadOnly, policy) =>
      db
        .select()
        .from(issueNotifications)
        .where(
          and(
            inbox(actor),
            visibleTo(db, actor, policy),
            unreadOnly ? isNull(issueNotifications.readAt) : undefined,
          ),
        ),
    lookupIssue: (actor, policy, reference) =>
      lookupReadableIssueSqlite(db, actor, policy, reference),
    selectSubscribers: (organisationId, issueId) =>
      db
        .select({ user: users })
        .from(issueSubscriptions)
        .innerJoin(
          users,
          and(eq(users.organisationId, organisationId), eq(users.id, issueSubscriptions.userId)),
        )
        .where(
          and(
            eq(issueSubscriptions.organisationId, organisationId),
            eq(issueSubscriptions.issueId, issueId),
            eq(issueSubscriptions.subscribed, true),
            eq(users.active, true),
          ),
        )
        .pipe(Effect.map((rows) => rows.map(({ user }) => user))),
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
        .where(and(inbox(actor, id), visibleTo(tx, actor, policy)))
        .pipe(Effect.map(([row]) => row)),
    setReadAt: (actor, id, readAt) =>
      tx.update(issueNotifications).set({ readAt }).where(inbox(actor, id)).pipe(Effect.asVoid),
    markAllRead: (actor, policy) =>
      tx
        .update(issueNotifications)
        .set({ readAt: epochMilliseconds })
        .where(and(inbox(actor), visibleTo(tx, actor, policy), isNull(issueNotifications.readAt)))
        .returning({ projectId: issueNotifications.projectId }),
    subscribe: (actor, issueId, subscribed) =>
      tx
        .insert(issueSubscriptions)
        .values({
          organisationId: actor.organisationId,
          issueId,
          userId: actor.id,
          subscribed,
          explicitChoice: true,
        })
        .onConflictDoUpdate({
          target: [
            issueSubscriptions.organisationId,
            issueSubscriptions.issueId,
            issueSubscriptions.userId,
          ],
          set: { subscribed, explicitChoice: true },
          setWhere: sql`not ${issueSubscriptions.explicitChoice} or ${issueSubscriptions.subscribed} <> ${Number(subscribed)}`,
        })
        .returning()
        .pipe(Effect.map((rows) => rows.length > 0)),
    audit: (actor, fields) => recordAuditSqlite(tx, actor, fields),
  };
}

export function sqliteNotificationStore(db: SqliteDatabase): NotificationStore {
  return {
    ...readsSqlite(db),
    transaction: (work) => db.transaction((tx) => work(writesSqlite(tx))),
  };
}
