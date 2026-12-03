import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database } from "./db";
import { isAdministrator, type Member } from "./identity";
import { activeFleetInitiatives } from "./initiatives";
import { lockIssues } from "./issues";
import { problem } from "./problems";
import { readProjectForWrite } from "./projects";
import { projectRepositories, projects } from "./schema";

export const listFleetCheckouts = (member: Member) =>
  Effect.gen(function* () {
    if (member.agentRank !== "rearAdmiral" || !member.agentFleetId)
      return yield* Effect.fail(
        problem(403, "Fleet checkout lists require the fleet's rear admiral."),
      );
    const db = yield* Database;
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        yield* tx.execute(sql`set transaction isolation level repeatable read read only`);
        const initiatives = yield* activeFleetInitiatives(tx, member);
        if (initiatives.length === 0) return { repositories: [] };
        const rows = yield* tx
          .selectDistinct({ repository: projectRepositories.repository })
          .from(projectRepositories)
          .innerJoin(
            projects,
            and(
              eq(projects.id, projectRepositories.projectId),
              eq(projects.organisationId, member.organisationId),
            ),
          )
          .where(
            and(
              eq(projectRepositories.organisationId, member.organisationId),
              eq(projectRepositories.fleetCheckoutEnabled, true),
              inArray(projects.initiativeId, initiatives),
              isNull(projects.archivedAt),
            ),
          )
          .orderBy(projectRepositories.repository);
        return { repositories: rows.map(({ repository }) => repository) };
      }),
    );
  });

export const setFleetCheckout = (
  member: Member,
  reference: string,
  payload: { repositories: ReadonlyArray<string>; version: number },
) =>
  Effect.gen(function* () {
    if (!isAdministrator(member))
      return yield* Effect.fail(
        problem(403, "Fleet checkout configuration requires an administrator."),
      );
    const db = yield* Database;
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        yield* lockIssues(tx, member);
        const { project, actor } = yield* readProjectForWrite(tx, member, reference);
        if (!isAdministrator(actor))
          return yield* Effect.fail(
            problem(403, "Fleet checkout configuration requires an administrator."),
          );
        if (project.archivedAt)
          return yield* Effect.fail(
            problem(409, "Unarchive the project before managing repositories."),
          );
        if (project.version !== payload.version)
          return yield* Effect.fail(problem(409, "The project version is stale.", project.version));
        const links = and(
          eq(projectRepositories.organisationId, project.organisationId),
          eq(projectRepositories.projectId, project.id),
        );
        const rows = yield* tx.select().from(projectRepositories).where(links);
        const enabled = new Set(payload.repositories.map((repo) => repo.toLowerCase()));
        const linked = new Set(rows.map(({ repository }) => repository));
        if ([...enabled].some((repo) => !linked.has(repo)))
          return yield* Effect.fail(problem(404, "Repository is not linked to this project."));
        const changed = rows.filter(
          (row) => row.fleetCheckoutEnabled !== enabled.has(row.repository),
        );
        if (changed.length === 0) return { version: project.version };
        const [saved] = yield* tx
          .update(projects)
          .set({ version: project.version + 1, updatedAt: sql`now()` })
          .where(
            and(
              eq(projects.id, project.id),
              eq(projects.organisationId, project.organisationId),
              eq(projects.version, project.version),
            ),
          )
          .returning({ version: projects.version });
        if (!saved) return yield* Effect.fail(problem(409, "The project version is stale."));
        for (const activate of [true, false]) {
          const names = changed
            .filter((row) => enabled.has(row.repository) === activate)
            .map(({ repository }) => repository);
          if (names.length)
            yield* tx
              .update(projectRepositories)
              .set({ fleetCheckoutEnabled: activate })
              .where(and(links, inArray(projectRepositories.repository, names)));
        }
        return saved;
      }),
    );
  });
