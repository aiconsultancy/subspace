import { and, eq, inArray, notInArray, sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import {
  bumpLinkedProjectVersions,
  catalogueProjectRepositories,
} from "../initiative-repositories";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { GithubEdits } from "./contract";

type Repositories = typeof postgres.projectRepositories | typeof sqlite.projectRepositories;
type RepositoryEdits = Pick<
  GithubEdits,
  "removeRepositoriesExcept" | "addRepositories" | "setCheckoutEnabled"
>;

export function repositoryEdits(
  table: Repositories,
  run: (statement: SQL) => ReturnType<RepositoryEdits["addRepositories"]>,
): RepositoryEdits {
  const scope = (organisationId: string, projectId: string) =>
    and(eq(table.organisationId, organisationId), eq(table.projectId, projectId));
  return {
    removeRepositoriesExcept: (org, project, repositories) =>
      run(
        sql`delete from ${table} where ${and(
          scope(org, project),
          repositories.length ? notInArray(table.repository, [...repositories]) : undefined,
        )}`,
      ),
    addRepositories: (org, project, repositories) => {
      if (repositories.length === 0) {
        throw new Error("values() must be called with at least one value");
      }
      const rows = repositories.map(
        (repository) =>
          sql`(${sql.param(org, table.organisationId)}, ${sql.param(project, table.projectId)}, ${sql.param(repository, table.repository)})`,
      );
      return Effect.gen(function* () {
        yield* run(sql`insert into ${table} (
        ${sql.identifier(table.organisationId.name)}, ${sql.identifier(table.projectId.name)},
        ${sql.identifier(table.repository.name)}
      ) values ${sql.join(rows, sql`, `)} on conflict do nothing`);
        yield* run(catalogueProjectRepositories(org, project));
      });
    },
    setCheckoutEnabled: (org, project, repositories, enabled) =>
      Effect.gen(function* () {
        if (!repositories.length) return;
        yield* run(sql`update ${table}
        set ${sql.identifier(table.fleetCheckoutEnabled.name)} = ${sql.param(enabled, table.fleetCheckoutEnabled)}
        where ${and(scope(org, project), inArray(table.repository, repositories))}`);
        yield* run(catalogueProjectRepositories(org, project));
        const initiative = sql`select initiative_id from projects where organisation_id = ${org} and id = ${project}`;
        const names = sql.join(
          repositories.map((name) => sql`${name}`),
          sql`, `,
        );
        yield* run(sql`update initiative_repositories set fleet_checkout_enabled = ${sql.param(enabled, table.fleetCheckoutEnabled)}
        where organisation_id = ${org} and initiative_id = (${initiative}) and repository in (${names})`);
        yield* run(bumpLinkedProjectVersions(org, initiative, repositories, project));
        yield* run(sql`update initiatives set version = version + 1
        where organisation_id = ${org} and id = (${initiative})`);
      }),
  };
}
