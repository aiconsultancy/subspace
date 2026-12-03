import { and, eq, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { AuditActor } from "../audit/contract";
import type { InitiativePolicy } from "../initiative-access/policy";

type Inbox = typeof postgres.issueNotifications | typeof sqlite.issueNotifications;
type VisibleIds = (actor: AuditActor, policy: InitiativePolicy) => SQL;

export function inboxQueries(inbox: Inbox, projects: VisibleIds, issues: VisibleIds) {
  const owned = (actor: AuditActor, id?: string) =>
    and(
      eq(inbox.organisationId, actor.organisationId),
      eq(inbox.userId, actor.id),
      id ? eq(inbox.id, id) : undefined,
    );

  // The project and issue need independent checks: an issue may have moved.
  const visible = (actor: AuditActor, policy: InitiativePolicy | null, id?: string) =>
    and(
      owned(actor, id),
      policy ? inArray(inbox.projectId, projects(actor, policy)) : undefined,
      policy ? inArray(inbox.issueId, issues(actor, policy)) : undefined,
    );
  const unread = (actor: AuditActor, policy: InitiativePolicy | null) =>
    and(visible(actor, policy), isNull(inbox.readAt));

  const setReadAt = (actor: AuditActor, id: string, readAt: Date | null) =>
    sql`update ${inbox} set ${sql.identifier(inbox.readAt.name)} = ${sql.param(readAt, inbox.readAt)}
        where ${owned(actor, id)}`;

  return { visible, unread, setReadAt };
}

type Subscriptions = typeof postgres.issueSubscriptions | typeof sqlite.issueSubscriptions;
type Users = typeof postgres.users | typeof sqlite.users;

export function subscriberQuery(
  subscriptions: Subscriptions,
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

/** One write reports whether an explicit subscription choice changed. */
export function writeSubscription<E>(
  run: (statement: SQL) => Effect.Effect<readonly unknown[], E>,
  subscriptions: Subscriptions,
  actor: AuditActor,
  issueId: string,
  subscribed: boolean,
) {
  const columns = [subscriptions.organisationId, subscriptions.issueId, subscriptions.userId];
  const key = sql.join(
    columns.map((column) => sql.identifier(column.name)),
    sql`, `,
  );
  const choice = sql.identifier(subscriptions.explicitChoice.name);
  const setting = sql.identifier(subscriptions.subscribed.name);
  const values = sql.join(
    [
      sql.param(actor.organisationId, subscriptions.organisationId),
      sql.param(issueId, subscriptions.issueId),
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
