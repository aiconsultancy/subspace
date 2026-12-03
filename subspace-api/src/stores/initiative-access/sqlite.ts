import { and, eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import {
  initiativeMemberships,
  initiatives,
  issues,
  organisations,
  projects,
  users,
} from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { lookupIssueSqlite } from "../issue-lookup/sqlite";
import { initiativeAuthorisation, type InitiativePolicy } from "./policy";

type Reader = Pick<SqliteDatabase, "select">;

export function sqliteInitiativeAuthorisation(db: Reader) {
  return initiativeAuthorisation({
    mode: (organisationId) =>
      db
        .select({ mode: organisations.initiativeAccessMode })
        .from(organisations)
        .where(eq(organisations.id, organisationId))
        .pipe(Effect.map(([row]) => row?.mode)),
    nodes: (member, narrow) =>
      db
        .select({
          id: initiatives.id,
          ownerId: initiatives.ownerId,
          parentId: initiatives.parentId,
          fleetId: initiatives.fleetId,
          archived: initiatives.archived,
          role: initiativeMemberships.role,
        })
        .from(initiatives)
        .leftJoin(
          initiativeMemberships,
          and(
            eq(initiativeMemberships.organisationId, initiatives.organisationId),
            eq(initiativeMemberships.initiativeId, initiatives.id),
            eq(initiativeMemberships.userId, member.id),
            narrow ? undefined : sql`false`,
          ),
        )
        .where(eq(initiatives.organisationId, member.organisationId)),
    memberships: (organisationId, userIds) =>
      db
        .select({
          userId: initiativeMemberships.userId,
          initiativeId: initiativeMemberships.initiativeId,
          role: initiativeMemberships.role,
        })
        .from(initiativeMemberships)
        .where(
          and(
            eq(initiativeMemberships.organisationId, organisationId),
            inArray(initiativeMemberships.userId, userIds),
          ),
        ),
    actor: (member) =>
      db
        .select()
        .from(users)
        .where(and(eq(users.organisationId, member.organisationId), eq(users.id, member.id)))
        .pipe(Effect.map(([row]) => row)),
  });
}

export function visibleProjectFilterSqlite(
  policy: InitiativePolicy | null,
  initiativeId: typeof projects.initiativeId,
) {
  if (!policy) return undefined;
  const ids = [...policy.grants.keys()];
  return ids.length ? inArray(initiativeId, ids) : sql`false`;
}

export function readableProjectIdsSqlite(
  db: Reader,
  member: Pick<Member, "organisationId">,
  policy: InitiativePolicy | null,
) {
  return db
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.organisationId, member.organisationId),
        visibleProjectFilterSqlite(policy, projects.initiativeId),
      ),
    );
}

export function readableIssueIdsSqlite(
  db: Reader,
  member: Pick<Member, "organisationId">,
  policy: InitiativePolicy | null,
) {
  return db
    .select({ id: issues.id })
    .from(issues)
    .where(
      and(
        eq(issues.organisationId, member.organisationId),
        policy
          ? inArray(issues.projectId, readableProjectIdsSqlite(db, member, policy))
          : undefined,
      ),
    );
}

export function lookupReadableIssueSqlite(
  db: Reader,
  member: Pick<Member, "organisationId">,
  policy: InitiativePolicy | null,
  reference: string,
) {
  return lookupIssueSqlite(
    db,
    member.organisationId,
    reference,
    policy ? inArray(issues.projectId, readableProjectIdsSqlite(db, member, policy)) : undefined,
  );
}
