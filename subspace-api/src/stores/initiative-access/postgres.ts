import { and, eq, inArray, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import type { Database } from "../../db";
import type { Member } from "../../identity";
import {
  initiativeMemberships,
  initiatives,
  issues,
  organisations,
  projects,
  projectMemberships,
  users,
} from "../../schema";
import { lookupIssuePostgres } from "../issue-lookup/postgres";
import { initiativeAuthorisation, type InitiativePolicy } from "./policy";
import { initiativeGrantQueries, projectGrantQueries, readableIds } from "./query";

type Reader = Pick<(typeof Database)["Service"], "select">;
const decodeFleetIds = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const linkedFleetIds =
  sql`coalesce((select json_agg(fleet_id order by fleet_id)::text from initiative_fleets f
  where f.organisation_id = ${initiatives.organisationId} and f.initiative_id = ${initiatives.id}), '[]')`.mapWith(
    decodeFleetIds,
  );
const grants = initiativeGrantQueries({ initiatives, initiativeMemberships });
const projectGrants = projectGrantQueries({ projects, projectMemberships });

export function postgresInitiativeAuthorisation(db: Reader) {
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
  readableProjects: readableProjectIds,
  readableIssues: readableIssueIds,
  readableIssueExists,
} = readableIds(projects, issues);

export function lookupReadableIssuePostgres(
  db: Reader,
  member: Pick<Member, "organisationId">,
  policy: InitiativePolicy | null,
  reference: string,
) {
  return lookupIssuePostgres(
    db,
    member.organisationId,
    reference,
    policy ? inArray(issues.projectId, readableProjectIds(member, policy)) : undefined,
  );
}
