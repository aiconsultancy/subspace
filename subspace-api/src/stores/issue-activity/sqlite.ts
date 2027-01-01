import { type SqliteClient } from "@effect/sql-sqlite-bun/SqliteClient";
import { and, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { Effect, Option } from "effect";
import { type Member, memberKind } from "../../identity";
import { inboxNotice } from "../../notification-types";
import { type SqliteDatabase } from "../../db/sqlite";
import {
  auditLogs,
  epochMilliseconds,
  issueActivity,
  issueNotifications,
  issueSubscriptions,
  issues,
  projects,
  users,
} from "../../db/sqlite-schema";
import {
  activityActorType,
  activityData,
  auditAction,
  eventAction,
  type IssueActivity,
} from "./activity";
import { touchIssueStatement } from "./query";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

/** The transaction a caller shares with its other typed issue work and the activity append. */
export type SqliteIssueTransaction = SqliteTransaction;

export const touchIssueSqlite = (
  tx: Pick<SqliteDatabase, "run">,
  organisationId: string,
  issueId: string,
) =>
  tx
    .run(
      touchIssueStatement(
        issues,
        organisationId,
        issueId,
        sql`max(${issues.lastActivityAt}, ${epochMilliseconds})`,
      ),
    )
    .pipe(Effect.asVoid);

export type IssueActivityPublisher = (payload: string) => Effect.Effect<void>;

/** All records in a batch belong to one actor and organisation. */
export type AppendSqliteIssueActivity = (
  activity: IssueActivity | readonly IssueActivity[],
) => Effect.Effect<void, ActivityError>;
type ActivityError = Effect.Error<ReturnType<typeof appendSqliteIssueActivities>>;

const inboxKinds = new Set([
  "issue.created",
  "issue.changed",
  "issue.state-derived",
  "comment.created",
  "comment.edited",
]);

// SQLite's older variable limit is 999. Reads bind one value per id; writes bind every column.
const readBatch = 400;
const writeBatch = 80;
const activityBatch = 70;

function* batches<T>(values: readonly T[], size: number) {
  for (let start = 0; start < values.length; start += size) yield values.slice(start, start + size);
}

const commentIdOf = (data: Record<string, unknown>) =>
  typeof data.commentId === "string" ? data.commentId.toLowerCase() : null;

const mentionedIdsOf = (data: Record<string, unknown>) =>
  Array.isArray(data.mentionUserIds)
    ? data.mentionUserIds.filter((value): value is string => typeof value === "string")
    : [];

const notificationTypeOf = (activity: Pick<IssueActivity, "kind" | "source" | "data">) =>
  activity.kind === "comment.created"
    ? ("issueCommentAdded" as const)
    : activity.kind === "issue.state-derived" ||
        Object.hasOwn(activity.data, "previousStateId") ||
        activity.source === "github"
      ? ("issueStateChanged" as const)
      : null;

const noticeMessages = {
  mentioned: " mentioned you.",
  issueAssigned: " assigned you an issue.",
  issueCommentAdded: " commented on an issue you follow.",
  issueStateChanged: " changed the state of an issue you follow.",
} as const;

/**
 * The SQLite activity writes bound to the one connection and publisher the runtime selected. A
 * caller cannot pair a transaction from one connection with another connection's `afterCommit`.
 */
export function sqliteIssueActivity(db: SqliteDatabase, publish: IssueActivityPublisher) {
  const scope = db.$client.transactionService;
  const accessRevisions = new Map<string, number>();
  const bumpAccessRevision = (organisationId: string) => {
    accessRevisions.set(organisationId, (accessRevisions.get(organisationId) ?? 0) + 1);
  };
  const publishAfterCommit: IssueActivityPublisher = (payload) =>
    db.$client.afterCommit(publish(payload));
  return {
    db,
    publishAfterCommit,
    accessRevision: (organisationId: string) => accessRevisions.get(organisationId) ?? 0,
    withIssueActivity: <A, E, R>(
      work: (
        transaction: SqliteIssueTransaction,
        append: AppendSqliteIssueActivity,
      ) => Effect.Effect<A, E, R>,
    ) =>
      db.transaction((transaction) =>
        Effect.gen(function* () {
          const owner = Option.getOrUndefined(yield* Effect.serviceOption(scope));
          if (!owner) return yield* Effect.die("The SQLite issue transaction was not opened.");
          const append: AppendSqliteIssueActivity = (activity) =>
            Effect.gen(function* () {
              const active = Option.getOrUndefined(yield* Effect.serviceOption(scope));
              if (active !== owner)
                return yield* Effect.die("Issue activity must be appended in its own transaction.");
              return yield* appendSqliteIssueActivities(
                db.$client,
                transaction,
                "kind" in activity ? [activity] : activity,
                publish,
              );
            });
          return yield* work(transaction, append);
        }),
      ),
    /**
     * Publishes that an organisation's initiative access changed, as the PostgreSQL access triggers
     * do. The payload goes out after the transaction that wrote the change commits, and is dropped
     * if it rolls back. Outside a transaction it goes out at once.
     */
    publishAccessChanged: (organisationId: string) =>
      Effect.sync(() => bumpAccessRevision(organisationId)).pipe(
        Effect.andThen(
          db.$client.afterCommit(
            Effect.sync(() => bumpAccessRevision(organisationId)).pipe(
              Effect.andThen(publish(JSON.stringify({ organisationId, accessChanged: true }))),
            ),
          ),
        ),
      ),
  } as const;
}

export type SqliteIssueActivity = ReturnType<typeof sqliteIssueActivity>;

const parents = alias(issues, "activity_parent");

function activityIssues(tx: SqliteIssueTransaction, organisationId: string, ids: string[]) {
  return tx
    .select({
      id: issues.id,
      projectId: issues.projectId,
      projectKey: projects.key,
      identifier: issues.identifier,
      title: issues.title,
      assigneeId: issues.assigneeId,
      parentIdentifier: parents.identifier,
      version: issues.version,
    })
    .from(issues)
    .innerJoin(
      projects,
      and(eq(projects.organisationId, issues.organisationId), eq(projects.id, issues.projectId)),
    )
    .leftJoin(
      parents,
      and(eq(parents.organisationId, issues.organisationId), eq(parents.id, issues.parentId)),
    )
    .where(and(eq(issues.organisationId, organisationId), inArray(issues.id, ids)));
}

type HintedIssue = Effect.Success<ReturnType<typeof activityIssues>>[number];

const issueHint = (organisationId: string, issue: HintedIssue) => ({
  organisationId,
  projectId: issue.projectId,
  projectKey: issue.projectKey,
  issueId: issue.id,
  identifier: issue.identifier,
  parentIdentifier: issue.parentIdentifier,
  version: issue.version,
});

/** As `hintIssuesPostgres`. */
export const hintIssuesSqlite = (
  tx: SqliteIssueTransaction,
  publishAfterCommit: IssueActivityPublisher,
  member: Member,
  issueIds: readonly string[],
) =>
  Effect.gen(function* () {
    if (!issueIds.length) return;
    const organisationId = member.organisationId.toLowerCase();
    for (const issue of yield* activityIssues(tx, organisationId, [...issueIds]))
      yield* publishAfterCommit(
        JSON.stringify({
          ...issueHint(organisationId, issue),
          action: eventAction("issue.changed"),
          actorType: memberKind(member),
          occurredAt: new Date().toISOString(),
        }),
      );
  });

function appendSqliteIssueActivities(
  client: SqliteClient,
  tx: SqliteTransaction,
  activities: readonly IssueActivity[],
  publish: IssueActivityPublisher,
) {
  return Effect.gen(function* () {
    const first = activities[0];
    if (!first) return;
    const { organisationId, actorId } = first;
    if (
      activities.some(
        (activity) => activity.organisationId !== organisationId || activity.actorId !== actorId,
      )
    )
      return yield* Effect.die("A batch of issue activity must have one organisation and actor.");
    const [actor] = actorId
      ? yield* tx
          .select({ displayName: users.displayName, agentRank: users.agentRank })
          .from(users)
          .where(and(eq(users.organisationId, organisationId), eq(users.id, actorId)))
      : [];
    const actorType = activityActorType(actorId, actor?.agentRank ?? null);
    const actorName = actor?.displayName ?? "GitHub";
    for (const batch of batches(activities, activityBatch)) {
      // Timestamps can tie within a batch. Order timeline and audit entries by monotonic ID.
      // SQLite does not guarantee RETURNING order, so match the returned rows by ID.
      const values = batch.map((activity) => ({
        id: Bun.randomUUIDv7(),
        organisationId,
        issueId: activity.issueId,
        actorId,
        source: activity.source,
        kind: activity.kind,
        data: activityData(activity),
      }));
      const stored = yield* tx.insert(issueActivity).values(values).returning();
      const byId = new Map(stored.map((row) => [row.id, row]));
      const issueRows = yield* activityIssues(tx, organisationId, [
        ...new Set(values.map(({ issueId }) => issueId)),
      ]);
      const byIssueId = new Map(issueRows.map((row) => [row.id, row]));
      const audits: (typeof auditLogs.$inferInsert)[] = [];
      const events: string[] = [];
      for (const { id } of values) {
        const activity = byId.get(id);
        if (!activity) return yield* Effect.die("The activity row was not returned.");
        const issue = byIssueId.get(activity.issueId);
        if (!issue) continue;
        // Use the stored data to match the PostgreSQL trigger's input after JSON serialisation.
        audits.push({
          id,
          organisationId,
          occurredAt: activity.createdAt,
          action: auditAction(activity),
          actorType,
          actorId,
          actorDisplayName: actorName,
          actorRank: actor?.agentRank ?? null,
          source: activity.source,
          entityType: "Issue",
          entityId: issue.id,
          projectId: issue.projectId,
          summary: activity.kind,
          changes: activity.data,
        });

        yield* appendInbox(client, tx, activity, id, issue, actorName, publish);
        const change = {
          ...issueHint(organisationId, issue),
          auditId: id,
          action: eventAction(activity.kind),
          actorType,
          occurredAt: activity.createdAt.toISOString(),
        };
        events.push(JSON.stringify(change));
        const sourceProjectId = activity.data.sourceProjectId;
        if (activity.kind === "issue.moved" && typeof sourceProjectId === "string") {
          const [source] = yield* tx
            .select({ id: projects.id, key: projects.key })
            .from(projects)
            .where(
              and(eq(projects.organisationId, organisationId), eq(projects.id, sourceProjectId)),
            );
          if (source)
            events.push(
              JSON.stringify({ ...change, projectId: source.id, projectKey: source.key }),
            );
        }
      }
      if (audits.length) yield* tx.insert(auditLogs).values(audits);
      if (events.length)
        yield* client.afterCommit(Effect.forEach(events, publish, { discard: true }));
    }
  });
}

function appendInbox(
  client: SqliteClient,
  tx: SqliteTransaction,
  activity: Omit<IssueActivity, "relayedCrew">,
  activityId: string,
  issue: { id: string; projectId: string; title: string; assigneeId: string | null },
  actorName: string,
  publish: IssueActivityPublisher,
) {
  return Effect.gen(function* () {
    const { data } = activity;
    // Match the PostgreSQL inbox trigger. Progress still emits normal audit and live events.
    const skipInbox =
      (activity.kind === "comment.created" || activity.kind === "comment.edited") &&
      (data.commentKind === "update" || data.commentKind === "status" || data.imported === true);
    if (inboxKinds.has(activity.kind) && !skipInbox) {
      const assigneeId = Object.hasOwn(data, "previousAssigneeId") ? issue.assigneeId : null;
      const subscribers = new Set<string>();
      if (
        (activity.kind === "issue.created" || activity.kind === "comment.created") &&
        activity.actorId
      )
        subscribers.add(activity.actorId);
      if (assigneeId) subscribers.add(assigneeId);
      const active = subscribers.size
        ? yield* tx
            .select({ id: users.id })
            .from(users)
            .where(
              and(
                eq(users.organisationId, activity.organisationId),
                eq(users.active, true),
                inArray(users.id, [...subscribers]),
              ),
            )
        : [];
      if (active.length)
        yield* tx
          .insert(issueSubscriptions)
          .values(
            active.map(({ id }) => ({
              organisationId: activity.organisationId,
              issueId: activity.issueId,
              userId: id,
            })),
          )
          .onConflictDoNothing();
      const noticeType = notificationTypeOf(activity);
      const candidates = new Map<string, keyof typeof noticeMessages>();
      for (const userId of mentionedIdsOf(data)) candidates.set(userId, "mentioned");
      if (
        assigneeId &&
        activity.actorId &&
        (activity.source === "rest" || activity.source === "mcp")
      )
        candidates.set(assigneeId, "issueAssigned");
      if (noticeType) {
        const subscriptions = yield* tx
          .select({ userId: issueSubscriptions.userId })
          .from(issueSubscriptions)
          .where(
            and(
              eq(issueSubscriptions.organisationId, activity.organisationId),
              eq(issueSubscriptions.issueId, activity.issueId),
              eq(issueSubscriptions.subscribed, true),
            ),
          );
        for (const { userId } of subscriptions)
          if (!candidates.has(userId)) candidates.set(userId, noticeType);
      }
      const wanted = [...candidates.keys()].filter((userId) => userId !== activity.actorId);
      const recipients: { id: string }[] = [];
      for (const batch of batches(wanted, readBatch))
        recipients.push(
          ...(yield* tx
            .select({ id: users.id })
            .from(users)
            .where(
              and(
                eq(users.organisationId, activity.organisationId),
                eq(users.active, true),
                inArray(users.id, batch),
              ),
            )),
        );
      const notificationRows = recipients.flatMap(({ id }) => {
        const type = candidates.get(id);
        if (!type) return [];
        return [
          {
            organisationId: activity.organisationId,
            userId: id,
            issueId: activity.issueId,
            projectId: issue.projectId,
            commentId: commentIdOf(data),
            actorUserId: activity.actorId,
            changeId: activityId,
            type,
            title: issue.title,
            body: actorName + noticeMessages[type],
          },
        ];
      });
      for (const batch of batches(notificationRows, writeBatch)) {
        const inserted = yield* tx
          .insert(issueNotifications)
          .values(batch)
          .onConflictDoNothing()
          .returning({ userId: issueNotifications.userId });
        yield* client.afterCommit(
          Effect.forEach(
            inserted,
            ({ userId }) => publish(inboxNotice(activity.organisationId, userId)),
            { discard: true },
          ),
        );
      }
    }
  });
}
