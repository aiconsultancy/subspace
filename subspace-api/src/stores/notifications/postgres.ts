import { and, getColumns, inArray, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import {
  currentScopedActor,
  readableIssueExists,
  readableProjectIds,
  scopedInitiativePolicy,
} from "../../initiative-policy";
import { lockOrganisation } from "../../organisation-lock";
import { issueNotifications, issueSubscriptions, notificationTime, users } from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import { lookupReadableIssuePostgres } from "../initiative-access/postgres";
import { readableDocumentExists } from "../documents/access";
import type {
  NotificationReads,
  NotificationStore,
  NotificationWrites,
  UnreadGroup,
} from "./contract";
import { inboxQueries, subscriberQuery, writeSubscription } from "./query";

type Reader = EffectPgDatabase;

// Keep the millisecond sort key used by existing inbox cursors.
const inbox = inboxQueries(
  issueNotifications,
  users,
  readableProjectIds,
  readableIssueExists,
  readableDocumentExists.postgres,
  notificationTime(issueNotifications.createdAt),
);
const item = {
  ...getColumns(issueNotifications),
  actorKind: inbox.actorKind,
  recordIdentifier: inbox.recordIdentifier,
};

function readsPostgres(db: Reader): NotificationReads {
  return {
    scope: (actor) => scopedInitiativePolicy(db, actor),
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
        .execute<Omit<UnreadGroup, "count"> & { count: string }>(
          inbox.unreadCounts(actor, policy, filters),
          "objects",
        )
        .pipe(Effect.map((rows) => rows.map((row) => ({ ...row, count: Number(row.count) })))),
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
    guardAccess: (organisationId) =>
      lockOrganisation(tx, organisationId, "share").pipe(Effect.asVoid),
    currentScopedActor: (actor) => currentScopedActor(tx, actor),
    lockInboxItem: (actor, id, policy) =>
      tx
        .select({ ...item, issueId: inbox.visibleIssueId(actor, policy) })
        .from(issueNotifications)
        .where(inbox.visible(actor, policy, id))
        .for("update")
        .pipe(Effect.map(([row]) => row)),
    setReadAt: (actor, id, readAt) =>
      tx.execute(inbox.setReadAt(actor, id, readAt), "objects").pipe(Effect.asVoid),
    markAllRead: (actor, policy, filters) =>
      tx
        .update(issueNotifications)
        .set({ readAt: sql`now()` })
        .where(
          inArray(
            issueNotifications.id,
            // Overlapping filters must lock the same inbox rows in the same order.
            tx
              .select({ id: issueNotifications.id })
              .from(issueNotifications)
              .where(inbox.matches(actor, policy, filters, true))
              .orderBy(issueNotifications.id)
              .for("update"),
          ),
        )
        .returning({ projectId: issueNotifications.projectId }),
    subscribe: (actor, issueId, subscribed) =>
      writeSubscription(
        (statement) => tx.execute(statement, "objects"),
        issueSubscriptions,
        issueSubscriptions.issueId,
        actor,
        issueId,
        subscribed,
      ),
    audit: (actor, fields) => recordAuditPostgres(tx, actor, fields),
  };
}

export function postgresNotificationStore(db: EffectPgDatabase): NotificationStore {
  return {
    ...readsPostgres(db),
    transaction: (work) => db.transaction((tx) => work(writesPostgres(tx))),
  };
}
