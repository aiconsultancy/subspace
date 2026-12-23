import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import { column } from "../../db/column";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { MembershipRole } from "../initiative-members/contract";

type RosterTables = Pick<
  typeof postgres | typeof sqlite,
  | "users"
  | "projects"
  | "projectMemberships"
  | "projectChatTopics"
  | "states"
  | "issues"
  | "projectUpdates"
>;

/** The exact membership key, with native UUID codecs for either store. */
export function projectMembershipScope<
  S extends Pick<typeof postgres | typeof sqlite, "projectMemberships">,
>(tables: S) {
  const memberships = column(tables, "projectMemberships");
  return (organisationId: string, projectId: string, userId?: string) =>
    and(
      eq(memberships.organisationId, organisationId),
      eq(memberships.projectId, projectId),
      userId === undefined ? undefined : eq(memberships.userId, userId),
    );
}

/** Share roster SQL. Each store supplies its column codecs and keeps its clock and display key. */
export function rosterQueries<S extends RosterTables>(tables: S) {
  const { issues, states, projectUpdates } = tables;
  const chat = column(tables, "projectChatTopics");
  const users = column(tables, "users");
  const projects = column(tables, "projects");
  const memberships = column(tables, "projectMemberships");
  const membershipKey = sql.join(
    [memberships.organisationId, memberships.projectId, memberships.userId].map((key) =>
      sql.identifier(key.name),
    ),
    sql`, `,
  );
  const membershipRole = sql.identifier(memberships.role.name);
  const actor = (organisationId: string, userId: string) =>
    and(eq(users.organisationId, organisationId), eq(users.id, userId));

  const membershipScope = projectMembershipScope(tables);

  const topicScope = (organisationId: string, projectId: string, userId: string) =>
    and(
      eq(chat.organisationId, organisationId),
      eq(chat.projectId, projectId),
      eq(chat.userId, userId),
    );

  return {
    chatCounts: (org: string, project: string) =>
      sql`select ${states.name} as state, cast(count(*) as integer) as count
          from ${issues} join ${states} on ${and(
            eq(issues.organisationId, states.organisationId),
            eq(issues.projectId, states.projectId),
            eq(issues.stateId, states.id),
          )} where ${and(
            eq(issues.organisationId, org),
            eq(issues.projectId, project),
            isNull(issues.archivedAt),
          )} group by ${states.name} order by ${states.name}`,
    chatUpdate: (org: string, project: string) =>
      sql`select substr(${projectUpdates.body}, 1, 1000) as body from ${projectUpdates}
          where ${and(eq(projectUpdates.organisationId, org), eq(projectUpdates.projectId, project))}
          order by ${projectUpdates.createdAt} desc, ${projectUpdates.id} desc limit 1`,
    topicScope,
    topicFields: { topics: column(chat, "topics") },
    setTopics: (organisationId: string, projectId: string, userId: string, topics: string[]) =>
      topics.length === 0
        ? sql`delete from ${chat} where ${topicScope(organisationId, projectId, userId)}`
        : sql`insert into ${chat} (organisation_id,project_id,user_id,topics)
            values (${sql.param(organisationId, chat.organisationId)}, ${sql.param(projectId, chat.projectId)},
              ${sql.param(userId, chat.userId)}, ${sql.param(topics, chat.topics)})
            on conflict (organisation_id,project_id,user_id) do update set topics = excluded.topics`,
    actorFields: {
      role: column(users, "role"),
      tokenRole: column(users, "tokenRole"),
      agentRank: column(users, "agentRank"),
      active: column(users, "active"),
    },
    actor,
    projectScope: (organisationId: string, id: string) =>
      and(eq(projects.organisationId, organisationId), eq(projects.id, id)),
    rosterFields: {
      userId: column(memberships, "userId"),
      role: column(memberships, "role"),
      displayName: column(users, "displayName"),
    },
    rosterJoin: and(
      eq(users.id, memberships.userId),
      eq(users.organisationId, memberships.organisationId),
    ),
    rosterOrder: asc(memberships.userId),
    roster: (organisationId: string, projectId: string, after?: string) =>
      and(
        membershipScope(organisationId, projectId),
        after === undefined ? undefined : gt(memberships.userId, after),
      ),
    membershipFields: { role: column(memberships, "role") },
    membership: membershipScope,
    upsertMembership: (
      organisationId: string,
      projectId: string,
      userId: string,
      role: MembershipRole,
    ) => sql`
      insert into ${memberships} (${membershipKey}, ${membershipRole})
      values (${sql.param(organisationId, memberships.organisationId)},
        ${sql.param(projectId, memberships.projectId)},
        ${sql.param(userId, memberships.userId)}, ${sql.param(role, memberships.role)})
      on conflict (${membershipKey}) do update set ${membershipRole} = excluded.${membershipRole}
    `,
    deleteMembership: (organisationId: string, projectId: string, userId: string) =>
      sql`delete from ${memberships} where ${membershipScope(organisationId, projectId, userId)}`,
    activeUserFields: {
      userId: column(users, "id"),
      displayName: column(users, "displayName"),
    },
    activeUser: (organisationId: string, userId: string) =>
      and(actor(organisationId, userId), eq(users.active, true), isNull(users.agentRank)),
  };
}
