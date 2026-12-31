import { and, eq, inArray, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import { onBackend } from "../db/selected";
import { sqliteReadSnapshot } from "../db/sqlite";
import { isAdministrator, type Member } from "../identity";
import {
  currentInitiativeActor,
  initiativeMode,
  loadInitiativePolicy,
  visibleProjectFilter,
  type InitiativePolicy,
} from "../initiative-policy";
import { problem } from "../problems";
import { projects, users } from "../schema";
import { postgresRows, type ReadRows, sqliteRows } from "../stores/fleet-reads/queries";
import { sqliteInitiativeAuthorisation } from "../stores/initiative-access/sqlite";
import { projectReference } from "../stores/project-lookup/lookup";
import { projectLeadJoin } from "../stores/project-lookup/query";

/** Match keys and UUIDs exactly as the individual project lookup does. */
function lookupProjects(
  read: ReadRows,
  actor: Member,
  policy: InitiativePolicy | null,
  references: readonly string[],
) {
  return Effect.gen(function* () {
    const named = references.map(projectReference);
    const ids = named.flatMap((ref) => (ref.kind === "id" ? [ref.id] : []));
    const keys = named.flatMap((ref) => (ref.kind === "key" ? [ref.key] : []));
    const rows = yield* read<{ id: string; key: string; archived: boolean | number }>(sql`
      select projects.id, projects.key, projects.archived_at is not null as archived
      from ${projects} join ${users} on ${projectLeadJoin(projects, users)}
      where ${and(
        eq(projects.organisationId, actor.organisationId),
        visibleProjectFilter(
          isAdministrator(actor) ? null : policy,
          projects.id,
          projects.initiativeId,
        ),
        or(
          ids.length ? inArray(projects.id, ids) : undefined,
          keys.length ? inArray(projects.key, keys) : undefined,
        ),
      )}`);
    const byId = new Map(rows.map((project) => [project.id, project]));
    const byKey = new Map(rows.map((project) => [project.key, project]));
    const resolved = new Set<string>();
    for (const ref of named) {
      const project = ref.kind === "id" ? byId.get(ref.id) : byKey.get(ref.key);
      if (!project) return yield* Effect.fail(problem(404, "Project not found."));
      if (project.archived) return yield* Effect.fail(problem(404, "Project unavailable."));
      resolved.add(project.id);
    }
    return resolved;
  });
}

/** The IDs of the projects a stream asks for, read together however many there are. */
export function streamProjects(member: Member, references: readonly string[]) {
  return onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          Effect.gen(function* () {
            const mode = yield* initiativeMode(tx, member);
            const actor = yield* currentInitiativeActor(tx, member);
            const policy =
              mode === "scoped" ? yield* loadInitiativePolicy(tx, actor, undefined, mode) : null;
            return yield* lookupProjects(postgresRows(tx), actor, policy, references);
          }),
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          Effect.gen(function* () {
            const reads = sqliteInitiativeAuthorisation(tx);
            const mode = yield* reads.mode(member);
            const actor = yield* reads.currentActor(member);
            const policy = mode === "scoped" ? yield* reads.load(actor, undefined, mode) : null;
            return yield* lookupProjects(sqliteRows(tx), actor, policy, references);
          }),
        ),
      ),
  });
}
