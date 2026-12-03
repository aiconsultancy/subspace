import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import {
  currentScopedActor,
  readableIssueIds,
  readableProjectIds,
  scopedInitiativePolicy,
} from "../../initiative-policy";
import { issueNotifications, issueSubscriptions, organisations, users } from "../../schema";
import type { AuditActor } from "../audit/contract";
import { recordAuditPostgres } from "../audit/postgres";
import type { InitiativePolicy } from "../initiative-access/policy";
import { lookupReadableIssuePostgres } from "../initiative-access/postgres";
import type { NotificationReads, NotificationStore, NotificationWrites } from "./contract";

type Reader = EffectPgDatabase;

const inbox = (actor: AuditActor, id?: string) =>
  and(
    eq(issueNotifications.organisationId, actor.organisationId),
    eq(issueNotifications.userId, actor.id),
    id ? eq(issueNotifications.id, id) : undefined,
  );

/** The notifications the caller's scope shows: those in readable projects and on readable issues. */
const visibleTo = (db: Reader, actor: AuditActor, policy: InitiativePolicy | null) =>
  policy
    ? and(
        inArray(issueNotifications.projectId, readableProjectIds(db, actor, policy)),
        inArray(issueNotifications.issueId, readableIssueIds(db, actor, policy)),
      )
    : undefined;

function readsPostgres(db: Reader): NotificationReads {
  return {
    scope: (actor) => scopedInitiativePolicy(db, actor),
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
      lookupReadableIssuePostgres(db, actor, policy, reference),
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

function writesPostgres(tx: EffectPgDatabase): NotificationWrites {
  return {
    ...readsPostgres(tx),
    lockIssues: (organisationId) =>
      tx
        .select({ id: organisations.id })
        .from(organisations)
        .where(eq(organisations.id, organisationId))
        .for("update")
        .pipe(Effect.asVoid),
    currentScopedActor: (actor) => currentScopedActor(tx, actor),
    lockInboxItem: (actor, id, policy) =>
      tx
        .select()
        .from(issueNotifications)
        .where(and(inbox(actor, id), visibleTo(tx, actor, policy)))
        .for("update")
        .pipe(Effect.map(([row]) => row)),
    setReadAt: (actor, id, readAt) =>
      tx.update(issueNotifications).set({ readAt }).where(inbox(actor, id)).pipe(Effect.asVoid),
    markAllRead: (actor, policy) =>
      tx
        .update(issueNotifications)
        .set({ readAt: sql`now()` })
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
          setWhere: sql`not ${issueSubscriptions.explicitChoice} or ${issueSubscriptions.subscribed} <> ${subscribed}`,
        })
        .returning()
        .pipe(Effect.map((rows) => rows.length > 0)),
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
