import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { column } from "../../db/column";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

type ApprovalTables = Pick<
  typeof postgres | typeof sqlite,
  "users" | "initiatives" | "initiativeMemberships" | "initiativeStakeholders"
>;

/** Active human eligibility for leads and approvers; ids must be in the backend's stored form. */
export function activeHumanScope<S extends Pick<ApprovalTables, "users">>(
  schema: S,
  organisationId: string,
) {
  const users = column(schema, "users");
  return and(
    eq(users.organisationId, organisationId),
    eq(users.active, true),
    isNull(users.agentRank),
  );
}

/**
 * Active human candidates and their branch relations, bound to the caller's native columns. Ids
 * must already be in the backend's stored form.
 */
export function approvalCandidateQueries<S extends ApprovalTables>(schema: S) {
  const users = column(schema, "users");
  const initiatives = column(schema, "initiatives");
  const memberships = column(schema, "initiativeMemberships");
  const stakeholders = column(schema, "initiativeStakeholders");
  return {
    activeHuman: (organisationId: string) => activeHumanScope(schema, organisationId),
    /** Owners, members of any ancestor branch and stakeholders of the initiative itself. */
    branchPeople: (initiativeId: string, ancestorIds: readonly string[]) =>
      or(
        sql`exists (select 1 from ${initiatives} where ${and(
          eq(initiatives.organisationId, users.organisationId),
          inArray(initiatives.id, [...ancestorIds]),
          eq(initiatives.ownerId, users.id),
        )})`,
        sql`exists (select 1 from ${memberships} where ${and(
          eq(memberships.organisationId, users.organisationId),
          inArray(memberships.initiativeId, [...ancestorIds]),
          eq(memberships.userId, users.id),
        )})`,
        sql`exists (select 1 from ${stakeholders} where ${and(
          eq(stakeholders.organisationId, users.organisationId),
          eq(stakeholders.initiativeId, initiativeId),
          eq(stakeholders.userId, users.id),
        )})`,
      ),
  };
}
