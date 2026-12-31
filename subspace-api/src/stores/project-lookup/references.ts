import { and, sql } from "drizzle-orm";
import { Effect } from "effect";
import { onBackend } from "../../db/selected";
import { sqliteReadSnapshot } from "../../db/sqlite";
import type { Member } from "../../identity";
import {
  type InitiativePolicy,
  scopedInitiativePolicy,
  visibleProjectFilter,
} from "../../initiative-policy";
import { problem } from "../../problems";
import { projects, users } from "../../schema";
import { postgresRows, type ReadRows, sqliteRows } from "../fleet-reads/queries";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { projectReference } from "./lookup";
import { projectLeadJoin, projectsScope } from "./query";

function lookupProjects(
  read: ReadRows,
  organisationId: string,
  policy: InitiativePolicy | null,
  references: readonly string[],
) {
  return Effect.gen(function* () {
    const rows = yield* read<{ id: string; key: string; archived: boolean | number }>(sql`
      select projects.id, projects.key, projects.archived_at is not null as archived
      from ${projects} join ${users} on ${projectLeadJoin(projects, users)}
      where ${and(
        projectsScope(projects, organisationId, references),
        visibleProjectFilter(policy, projects.id, projects.initiativeId),
      )}`);
    const byId = new Map(rows.map((project) => [project.id, project]));
    const byKey = new Map(rows.map((project) => [project.key, project]));
    const resolved = new Set<string>();
    for (const ref of references.map(projectReference)) {
      const project = ref.kind === "id" ? byId.get(ref.id) : byKey.get(ref.key);
      if (!project) return yield* Effect.fail(problem(404, "Project not found."));
      if (project.archived) return yield* Effect.fail(problem(404, "Project unavailable."));
      resolved.add(project.id);
    }
    return resolved;
  });
}

/** The IDs of active projects that the member can see, read together however many there are. */
export function activeProjectIds(member: Member, references: readonly string[]) {
  if (!references.length) return Effect.succeed(new Set<string>());
  const org = member.organisationId;
  return onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          Effect.flatMap(scopedInitiativePolicy(tx, member), (policy) =>
            lookupProjects(postgresRows(tx), org, policy, references),
          ),
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          Effect.flatMap(sqliteInitiativeAuthorisation(tx).scoped(member), (policy) =>
            lookupProjects(sqliteRows(tx), org, policy, references),
          ),
        ),
      ),
  });
}
