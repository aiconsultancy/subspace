import { and, eq, inArray, sql, type Column } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { Member } from "../../identity";
import { column } from "../../db/column";
import type { InitiativePolicy } from "./policy";

/** Organisation mode adds no restriction. An empty scoped grant must match no projects. */
export function visibleProjectFilter(policy: InitiativePolicy | null, initiativeId: Column) {
  if (!policy) return undefined;
  const ids = [...policy.grants.keys()];
  return ids.length ? inArray(initiativeId, ids) : sql`false`;
}

/** These subqueries run as part of their enclosing statement, on its connection or transaction. */
export function readableIds(
  projects: typeof postgres.projects | typeof sqlite.projects,
  issues: typeof postgres.issues | typeof sqlite.issues,
) {
  type Scope = Pick<Member, "organisationId">;
  const readableProjects = (member: Scope, policy: InitiativePolicy | null) =>
    sql`(select ${projects.id} from ${projects} where ${and(
      eq(projects.organisationId, member.organisationId),
      visibleProjectFilter(policy, projects.initiativeId),
    )})`;
  const readableIssues = (member: Scope, policy: InitiativePolicy | null) =>
    sql`(select ${issues.id} from ${issues} where ${and(
      eq(issues.organisationId, member.organisationId),
      policy ? inArray(issues.projectId, readableProjects(member, policy)) : undefined,
    )})`;
  return { readableProjects, readableIssues };
}

type InitiativeTables = Pick<
  typeof postgres | typeof sqlite,
  "initiatives" | "initiativeMemberships"
>;

export function initiativeGrantQueries<S extends InitiativeTables>(schema: S) {
  const initiatives = column(schema, "initiatives");
  const memberships = column(schema, "initiativeMemberships");
  return {
    nodes: {
      id: column(initiatives, "id"),
      ownerId: column(initiatives, "ownerId"),
      parentId: column(initiatives, "parentId"),
      fleetId: column(initiatives, "fleetId"),
      archived: column(initiatives, "archived"),
      role: column(memberships, "role"),
    },
    nodeScope: (organisationId: string) => eq(initiatives.organisationId, organisationId),
    grantJoin: (userId: string, narrow: boolean) =>
      and(
        eq(memberships.organisationId, initiatives.organisationId),
        eq(memberships.initiativeId, initiatives.id),
        eq(memberships.userId, userId),
        narrow ? undefined : sql`false`,
      ),
    memberships: {
      userId: column(memberships, "userId"),
      initiativeId: column(memberships, "initiativeId"),
      role: column(memberships, "role"),
    },
    membershipScope: (organisationId: string, userIds: readonly string[]) =>
      and(
        eq(memberships.organisationId, organisationId),
        inArray(memberships.userId, [...userIds]),
      ),
  };
}
