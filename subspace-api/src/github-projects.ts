import type { Database } from "./db";
import { onBackend } from "./db/selected";
import type { Member } from "./identity";
import { githubReadSettingsPostgres } from "./stores/github-read-settings/postgres";
import { githubReadSettingsSqlite } from "./stores/github-read-settings/sqlite";
import {
  repositoryProjectReferencesWith,
  repositoryProjectsWith,
} from "./stores/github-read-settings/policy";

type Db = (typeof Database)["Service"];

export function repositoryProjects(
  member: Member,
  input: { repository: string; includeArchived?: boolean; cursor?: string; limit?: number },
) {
  return onBackend({
    postgres: (db) => repositoryProjectsWith(githubReadSettingsPostgres(db), member, input),
    sqlite: ({ db }) => repositoryProjectsWith(githubReadSettingsSqlite(db), member, input),
  });
}

/** Active projects linked to the requested repositories, in request order then project-key order. */
export function repositoryProjectReferences(
  db: Db,
  organisationId: string,
  repositories: readonly string[],
) {
  return repositoryProjectReferencesWith(
    githubReadSettingsPostgres(db),
    organisationId,
    repositories,
  );
}
