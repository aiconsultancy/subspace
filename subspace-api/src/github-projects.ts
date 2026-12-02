import { and, eq, inArray, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { Database } from "./db";
import {
  scopedInitiativePolicy,
  visibleProjectFilter,
  waitingForInitiative,
} from "./initiative-policy";
import type { Member } from "./identity";
import { byKey, page } from "./paging";
import { projectDto } from "./projects";
import { projectRepositories, projects, users } from "./schema";

type Db = (typeof Database)["Service"];

export function repositoryProjects(
  member: Member,
  input: { repository: string; includeArchived?: boolean; cursor?: string; limit?: number },
) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const org = member.organisationId;
    const repo = input.repository.toLowerCase();
    const policy = yield* scopedInitiativePolicy(db, member);
    if (policy?.waiting) return yield* Effect.fail(waitingForInitiative());
    const records = yield* db
      .select({ project: projects, lead: users })
      .from(projectRepositories)
      .innerJoin(
        projects,
        and(eq(projects.organisationId, org), eq(projects.id, projectRepositories.projectId)),
      )
      .innerJoin(users, and(eq(users.organisationId, org), eq(users.id, projects.leadId)))
      .where(
        and(
          eq(projectRepositories.organisationId, org),
          eq(projectRepositories.repository, repo),
          visibleProjectFilter(policy, projects.initiativeId),
          input.includeArchived ? undefined : isNull(projects.archivedAt),
        ),
      );
    const key = ({ project }: (typeof records)[number]) => project.key;
    const result = yield* page(
      records.sort(byKey(key)),
      { org, repo, includeArchived: Boolean(input.includeArchived) },
      key,
      input.limit,
      input.cursor,
    );
    return { ...result, items: result.items.map(({ project, lead }) => projectDto(project, lead)) };
  });
}

/** Active projects linked to the requested repositories, in request order then project-key order. */
export function repositoryProjectReferences(
  db: Db,
  organisationId: string,
  repositories: readonly string[],
) {
  const requested = [...new Set(repositories.map((repository) => repository.toLowerCase()))];
  if (!requested.length) return Effect.succeed([]);
  const repos = projectRepositories;
  return db
    .select({ repository: repos.repository, id: projects.id, key: projects.key })
    .from(repos)
    .innerJoin(
      projects,
      and(eq(projects.organisationId, organisationId), eq(projects.id, repos.projectId)),
    )
    .where(
      and(
        eq(repos.organisationId, organisationId),
        inArray(repos.repository, requested),
        isNull(projects.archivedAt),
      ),
    )
    .pipe(
      Effect.map((references) => {
        const grouped = Map.groupBy(
          references.sort(byKey((project) => project.key)),
          (row) => row.repository,
        );
        return requested.flatMap((repository) => grouped.get(repository) ?? []);
      }),
    );
}
