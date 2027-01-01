import { sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Effect } from "effect";
import { type Database } from "./db";
import { postgresLiteralSearch } from "./db/literal-search";
import { type Member } from "./identity";
import { type IssueQuery } from "./issue-contract";
import { readProject } from "./projects";
import { type InitiativePolicy, waitingForInitiative } from "./initiative-policy";
import * as schema from "./schema";
import { issueWhere, namedCycles } from "./stores/issue-list/query";

type Db = (typeof Database)["Service"];
export type IssueFilter = Omit<typeof IssueQuery.Type, "limit" | "cursor" | "parentFor">;

/** The policy must belong to the caller's read snapshot. */
export function issueConditions(
  db: Db,
  member: Member,
  policy: InitiativePolicy | null,
  filters: IssueFilter,
  parent?: string,
) {
  return Effect.gen(function* () {
    const project = filters.project
      ? (yield* readProject(db, member, filters.project, policy)).project
      : null;
    if (!project && policy?.waiting) return yield* Effect.fail(waitingForInitiative());
    const named = namedCycles(
      { tables: schema, calendar: alias(schema.cycles, "calendar") },
      member.organisationId,
      filters.cycle,
      project?.id,
    );
    const cycles = named
      ? yield* db.select({ id: schema.cycles.id }).from(schema.cycles).where(named)
      : [];
    return {
      project,
      where: issueWhere(
        {
          tables: schema,
          stateName: sql`lower(${schema.states.name})`,
          search: postgresLiteralSearch,
          searchColumns: [
            schema.issues.identifier,
            schema.issues.title,
            schema.issues.summary,
            schema.issues.description,
          ],
          nativeId: (id) => id,
        },
        member,
        policy,
        filters,
        cycles.map(({ id }) => id),
        project?.id,
        parent,
      ),
    };
  });
}
