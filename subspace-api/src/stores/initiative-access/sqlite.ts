import { and, eq, inArray, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import {
  initiativeMemberships,
  initiatives,
  issues,
  organisations,
  projects,
  projectMemberships,
  users,
} from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { lookupIssueSqlite } from "../issue-lookup/sqlite";
import { initiativeAuthorisation, type InitiativePolicy } from "./policy";
import { initiativeGrantQueries, projectGrantQueries, readableIds } from "./query";

type Reader = Pick<SqliteDatabase, "select">;
const decodeFleetIds = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const linkedFleetIds =
  sql`coalesce((select json_group_array(fleet_id order by fleet_id) from initiative_fleets f
  where f.organisation_id = ${initiatives.organisationId} and f.initiative_id = ${initiatives.id}), '[]')`.mapWith(
    decodeFleetIds,
  );
const grants = initiativeGrantQueries({ initiatives, initiativeMemberships });
const projectGrants = projectGrantQueries({ projects, projectMemberships });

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
        .select({ ...grants.nodes, fleetIds: linkedFleetIds })
        .from(initiatives)
        .leftJoin(initiativeMemberships, grants.grantJoin(member.id, narrow))
        .where(grants.nodeScope(member.organisationId)),
    memberships: (organisationId, userIds) =>
      db
        .select(grants.memberships)
        .from(initiativeMemberships)
        .where(grants.membershipScope(organisationId, userIds)),
    projectMemberships: (organisationId, userIds) =>
      db
        .select(projectGrants.selection)
        .from(projectMemberships)
        .innerJoin(projects, projectGrants.join)
        .where(projectGrants.scope(organisationId, userIds)),
    actor: (member) =>
      db
        .select()
        .from(users)
        .where(and(eq(users.organisationId, member.organisationId), eq(users.id, member.id)))
        .pipe(Effect.map(([row]) => row)),
  });
}

export const {
  readableProjects: readableProjectIdsSqlite,
  readableIssues: readableIssueIdsSqlite,
  readableIssueExists: readableIssueExistsSqlite,
} = readableIds(projects, issues);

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
    policy ? inArray(issues.projectId, readableProjectIdsSqlite(member, policy)) : undefined,
  );
}
