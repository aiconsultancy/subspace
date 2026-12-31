import { and, eq, inArray, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import { visibleProjectFilter, type InitiativePolicy } from "../initiative-policy";
import { problem } from "../problems";
import { projects, users } from "../schema";
import type { ReadRows } from "../stores/fleet-reads/queries";
import { projectReference } from "../stores/project-lookup/lookup";
import { projectLeadJoin } from "../stores/project-lookup/query";

/** Match keys and UUIDs exactly as the individual project lookup does. */
export function resolveProjectReferences(
  read: ReadRows,
  organisationId: string,
  policy: InitiativePolicy | null,
  references: readonly string[],
) {
  return Effect.gen(function* () {
    const resolved = new Set<string>();
    if (!references.length) return resolved;
    const named = references.map(projectReference);
    const ids = named.flatMap((ref) => (ref.kind === "id" ? [ref.id] : []));
    const keys = named.flatMap((ref) => (ref.kind === "key" ? [ref.key] : []));
    const rows = yield* read<{ id: string; key: string; archived: boolean | number }>(sql`
      select projects.id, projects.key, projects.archived_at is not null as archived
      from ${projects} join ${users} on ${projectLeadJoin(projects, users)}
      where ${and(
        eq(projects.organisationId, organisationId),
        visibleProjectFilter(policy, projects.id, projects.initiativeId),
        or(
          ids.length ? inArray(projects.id, ids) : undefined,
          keys.length ? inArray(projects.key, keys) : undefined,
        ),
      )}`);
    const byId = new Map(rows.map((project) => [project.id, project]));
    const byKey = new Map(rows.map((project) => [project.key, project]));
    for (const ref of named) {
      const project = ref.kind === "id" ? byId.get(ref.id) : byKey.get(ref.key);
      if (!project) return yield* Effect.fail(problem(404, "Project not found."));
      if (project.archived) return yield* Effect.fail(problem(404, "Project unavailable."));
      resolved.add(project.id);
    }
    return resolved;
  });
}
