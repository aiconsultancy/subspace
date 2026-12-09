import { and, asc, eq, gt, inArray, isNotNull, isNull, not, sql } from "drizzle-orm";
import { column } from "../../db/column";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { MembershipRole, PeopleScope } from "./contract";

type RosterTables = Pick<
  typeof postgres | typeof sqlite,
  | "users"
  | "initiatives"
  | "initiativeMemberships"
  | "memberActivity"
  | "projects"
  | "projectMemberships"
>;

/** The exact membership key, with native UUID codecs for either store. */
export function initiativeMembershipScope<
  S extends Pick<typeof postgres | typeof sqlite, "initiativeMemberships">,
>(tables: S) {
  const memberships = column(tables, "initiativeMemberships");
  return (organisationId: string, initiativeId: string, userId?: string) =>
    and(
      eq(memberships.organisationId, organisationId),
      eq(memberships.initiativeId, initiativeId),
      userId === undefined ? undefined : eq(memberships.userId, userId),
    );
}

/** Share roster SQL. Each store supplies its column codecs and keeps its clock and display key. */
export function rosterQueries<S extends RosterTables>(tables: S) {
  const users = column(tables, "users");
  const initiatives = column(tables, "initiatives");
  const memberships = column(tables, "initiativeMemberships");
  const activity = column(tables, "memberActivity");
  const projects = column(tables, "projects");
  const projectMemberships = column(tables, "projectMemberships");
  const membershipKey = sql.join(
    [memberships.organisationId, memberships.initiativeId, memberships.userId].map((key) =>
      sql.identifier(key.name),
    ),
    sql`, `,
  );
  const membershipRole = sql.identifier(memberships.role.name);
  const actor = (organisationId: string, userId: string) =>
    and(eq(users.organisationId, organisationId), eq(users.id, userId));

  const membershipScope = initiativeMembershipScope(tables);
  // Show the recorded Entra role when the provider supplies roles for this deployment.
  // Accounts without a recorded role can still administer through their provisioned role.
  const peopleAdministrator = (useTokenRole: boolean) =>
    eq(
      useTokenRole ? sql`coalesce(${users.tokenRole}, ${users.role})` : sql`${users.role}`,
      "admin",
    );
  // Token-only administrators can still need scoped memberships on a paired or linked sign-in.
  const peopleAdministratorForAllSignIns = (useTokenRole: boolean) =>
    sql`(${eq(users.role, "admin")} and ${peopleAdministrator(useTokenRole)})`;

  return {
    actorFields: {
      role: column(users, "role"),
      tokenRole: column(users, "tokenRole"),
      agentRank: column(users, "agentRank"),
      active: column(users, "active"),
    },
    actor,
    initiativeScope: (organisationId: string, id: string) =>
      and(eq(initiatives.organisationId, organisationId), eq(initiatives.id, id)),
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
    roster: (organisationId: string, initiativeId: string, after?: string) =>
      and(
        membershipScope(organisationId, initiativeId),
        after === undefined ? undefined : gt(memberships.userId, after),
      ),
    membershipFields: { role: column(memberships, "role") },
    membership: membershipScope,
    upsertMembership: (
      organisationId: string,
      initiativeId: string,
      userId: string,
      role: MembershipRole,
    ) => sql`
      insert into ${memberships} (${membershipKey}, ${membershipRole})
      values (${sql.param(organisationId, memberships.organisationId)},
        ${sql.param(initiativeId, memberships.initiativeId)},
        ${sql.param(userId, memberships.userId)}, ${sql.param(role, memberships.role)})
      on conflict (${membershipKey}) do update set ${membershipRole} = excluded.${membershipRole}
    `,
    deleteMembership: (organisationId: string, initiativeId: string, userId: string) =>
      sql`delete from ${memberships} where ${membershipScope(organisationId, initiativeId, userId)}`,
    activeUserFields: {
      userId: column(users, "id"),
      displayName: column(users, "displayName"),
    },
    activeUser: (organisationId: string, userId: string) =>
      and(actor(organisationId, userId), eq(users.active, true)),
    peopleFields: (useTokenRole: boolean) => ({
      id: column(users, "id"),
      displayName: column(users, "displayName"),
      username: column(users, "username"),
      email: column(users, "email"),
      isAdmin: peopleAdministrator(useTokenRole).mapWith(Boolean),
      isAdminForAllSignIns: peopleAdministratorForAllSignIns(useTokenRole).mapWith(Boolean),
      lastActiveAt: column(activity, "lastActiveAt"),
    }),
    peopleActivityJoin: and(
      eq(activity.organisationId, users.organisationId),
      eq(activity.userId, users.id),
    ),
    people: (organisationId: string, { withoutAccess, useTokenRole }: PeopleScope) =>
      and(
        eq(users.organisationId, organisationId),
        eq(users.active, true),
        isNull(users.agentRank),
        withoutAccess ? not(peopleAdministratorForAllSignIns(useTokenRole)) : undefined,
        withoutAccess
          ? sql`not exists (select 1 from ${projectMemberships}
              inner join ${projects} on ${and(eq(projectMemberships.organisationId, projects.organisationId), eq(projectMemberships.projectId, projects.id))}
              where ${and(eq(projectMemberships.organisationId, organisationId), eq(projectMemberships.userId, users.id), isNotNull(projects.initiativeId))})`
          : undefined,
        withoutAccess
          ? sql`not exists (select 1 from ${memberships} where ${and(
              eq(memberships.organisationId, organisationId),
              eq(memberships.userId, users.id),
            )})`
          : undefined,
        withoutAccess
          ? sql`not exists (select 1 from ${initiatives} where ${and(
              eq(initiatives.organisationId, organisationId),
              eq(initiatives.ownerId, users.id),
            )})`
          : undefined,
      ),
    ownershipFields: {
      userId: column(initiatives, "ownerId"),
      id: column(initiatives, "id"),
    },
    ownership: (organisationId: string, userIds: readonly string[]) =>
      and(eq(initiatives.organisationId, organisationId), inArray(initiatives.ownerId, userIds)),
  };
}
