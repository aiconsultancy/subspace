import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import type { Database } from "../../db";
import type { Member } from "../../identity";
import {
  initiativeMemberships,
  initiatives,
  issues,
  organisations,
  projects,
  users,
} from "../../schema";
import { lookupIssuePostgres } from "../issue-lookup/postgres";
import { initiativeAuthorisation, type InitiativePolicy } from "./policy";
import { initiativeGrantQueries, readableIds } from "./query";

type Reader = Pick<(typeof Database)["Service"], "select">;
const grants = initiativeGrantQueries({ initiatives, initiativeMemberships });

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
        .select(grants.nodes)
        .from(initiatives)
        .leftJoin(initiativeMemberships, grants.grantJoin(member.id, narrow))
        .where(grants.nodeScope(member.organisationId)),
    memberships: (organisationId, userIds) =>
      db
        .select(grants.memberships)
        .from(initiativeMemberships)
        .where(grants.membershipScope(organisationId, userIds)),
    actor: (member) =>
      db
        .select()
        .from(users)
        .where(and(eq(users.organisationId, member.organisationId), eq(users.id, member.id)))
        .pipe(Effect.map(([row]) => row)),
  });
}

export const { readableProjects: readableProjectIds, readableIssues: readableIssueIds } =
  readableIds(projects, issues);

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
