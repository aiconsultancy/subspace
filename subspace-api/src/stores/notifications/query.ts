import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  sql,
  type Column,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import { Effect } from "effect";
import type * as sqlite from "../../db/sqlite-schema";
import {
  importantNotificationTypes,
  notificationFromValues,
  type NotificationFrom,
} from "../../notification-types";
import type { InboxCursorAnchor } from "../../paging";
import type * as postgres from "../../schema";
import type { AuditActor } from "../audit/contract";
import type { InitiativePolicy } from "../initiative-access/policy";
import type { NotificationFilters, NotificationRow, NotificationType } from "./contract";

type Inbox = typeof postgres.issueNotifications | typeof sqlite.issueNotifications;
type Users = typeof postgres.users | typeof sqlite.users;
type VisibleIds = (actor: AuditActor, policy: InitiativePolicy) => SQL;
type VisibleExists = (actor: AuditActor, policy: InitiativePolicy, id: SQLWrapper) => SQL;

export function inboxQueries(
  inbox: Inbox,
  users: Users,
  projects: VisibleIds,
  issueExists: VisibleExists,
  documentExists: VisibleExists,
  milliseconds = sql`${inbox.createdAt}`,
) {
  const owned = (actor: AuditActor, id?: string) =>
    and(
      eq(inbox.organisationId, actor.organisationId),
      eq(inbox.userId, actor.id),
      id ? eq(inbox.id, id) : undefined,
    );

  const readableIssue = (actor: AuditActor, policy: InitiativePolicy) =>
    issueExists(actor, policy, inbox.issueId);

  // A document notice follows its document. A decision notice follows its decision's project.
  // Issue-only notices also follow the issue.
  const visibleIssueId = (actor: AuditActor, policy: InitiativePolicy | null) =>
    policy
      ? sql<string | null>`case when ${readableIssue(actor, policy)} then ${inbox.issueId} end`
      : sql<string | null>`${inbox.issueId}`;
  const visible = (actor: AuditActor, policy: InitiativePolicy | null, id?: string) =>
    and(
      owned(actor, id),
      policy
        ? or(
            documentExists(actor, policy, inbox.documentId),
            and(
              inArray(inbox.projectId, projects(actor, policy)),
              or(isNotNull(inbox.decisionId), readableIssue(actor, policy)),
            ),
          )
        : undefined,
    );
  // Use the current actor record, including former members. A missing record has no kind.
  const actorKind = sql<NotificationRow["actorKind"]>`(
    select case when ${users.agentRank} is null then 'human' else 'agent' end
    from ${users}
    where ${users.organisationId} = ${inbox.organisationId} and ${users.id} = ${inbox.actorUserId}
  )`;
  const [people, agents] = notificationFromValues;
  const from =
    sql<NotificationFrom>`case when ${actorKind} = 'human' then ${people} else ${agents} end`.inlineParams();
  const type = sql<NotificationType>`${inbox.type}`;
  const matches = (
    actor: AuditActor,
    policy: InitiativePolicy | null,
    filters: NotificationFilters,
    unreadOnly: boolean,
  ) =>
    and(
      visible(actor, policy),
      unreadOnly ? isNull(inbox.readAt) : undefined,
      filters.types ? inArray(inbox.type, filters.types) : undefined,
      filters.from ? eq(from, filters.from) : undefined,
      filters.important
        ? or(inArray(inbox.type, importantNotificationTypes), eq(actorKind, "human"))
        : undefined,
    );

  const after = (anchor: InboxCursorAnchor) => {
    const time = sql.param(anchor.createdAt, inbox.createdAt);
    return or(lt(milliseconds, time), and(eq(milliseconds, time), gt(inbox.id, anchor.id)));
  };

  const setReadAt = (actor: AuditActor, id: string, readAt: Date | null) =>
    sql`update ${inbox} set ${sql.identifier(inbox.readAt.name)} = ${sql.param(readAt, inbox.readAt)}
        where ${owned(actor, id)}`;

  return {
    visible,
    visibleIssueId,
    // Apply the inbox target precedence. Never expose a linked issue on a
    // decision or document notification, even if it is in another project.
    recordIdentifier: sql<string | null>`case
      when ${inbox.documentId} is not null then null
      when ${inbox.decisionId} is not null then
        (select d.identifier from project_decisions d where d.organisation_id=${inbox.organisationId}
         and d.id=${inbox.decisionId} and d.project_id=${inbox.projectId})
      else (select i.identifier from issues i where i.organisation_id=${inbox.organisationId}
         and i.id=${inbox.issueId}) end`,
    matches,
    actorKind,
    after,
    order: [desc(milliseconds), asc(inbox.id)],
    counts: { type, from, count: count() },
    groups: [type, from],
    setReadAt,
  };
}

type IssueSubscriptions = typeof postgres.issueSubscriptions | typeof sqlite.issueSubscriptions;
type Subscriptions =
  | IssueSubscriptions
  | typeof postgres.documentSubscriptions
  | typeof sqlite.documentSubscriptions;

export function subscriberQuery(
  subscriptions: IssueSubscriptions,
  users: Users,
  organisationId: string,
  issueId: string,
) {
  return {
    join: and(eq(users.organisationId, organisationId), eq(users.id, subscriptions.userId)),
    where: and(
      eq(subscriptions.organisationId, organisationId),
      eq(subscriptions.issueId, issueId),
      eq(subscriptions.subscribed, true),
      eq(users.active, true),
    ),
  };
}

/** One write reports whether an explicit choice to follow the subject, an issue or a document, changed. */
export function writeSubscription<E>(
  run: (statement: SQL) => Effect.Effect<readonly unknown[], E>,
  subscriptions: Subscriptions,
  subject: Column,
  actor: Pick<AuditActor, "id" | "organisationId">,
  subjectId: string,
  subscribed: boolean,
) {
  const columns = [subscriptions.organisationId, subject, subscriptions.userId];
  const key = sql.join(
    columns.map((column) => sql.identifier(column.name)),
    sql`, `,
  );
  const choice = sql.identifier(subscriptions.explicitChoice.name);
  const setting = sql.identifier(subscriptions.subscribed.name);
  const values = sql.join(
    [
      sql.param(actor.organisationId, subscriptions.organisationId),
      sql.param(subjectId, subject),
      sql.param(actor.id, subscriptions.userId),
      sql.param(subscribed, subscriptions.subscribed),
    ],
    sql`, `,
  );
  return run(sql`
    insert into ${subscriptions} (${key}, ${setting}, ${choice})
    values (${values}, true)
    on conflict (${key}) do update set ${setting} = excluded.${setting}, ${choice} = true
    where ${or(eq(subscriptions.explicitChoice, false), ne(subscriptions.subscribed, subscribed))}
    returning 1
  `).pipe(Effect.map((rows) => rows.length > 0));
}
