import { onBackend } from "./db/selected";
import type { Member } from "./identity";
import type { ProjectUpdate } from "./projects";
import { editProjectWith } from "./stores/project-writes/policy";
import { projectWritesPostgres } from "./stores/project-writes/postgres";
import { editProjectSqlite } from "./stores/project-writes/sqlite";

export const editProject = (
  member: Member,
  reference: string,
  data: { version?: number; archived?: boolean; fields?: typeof ProjectUpdate.Type },
) =>
  onBackend({
    postgres: (db) =>
      db.transaction((tx) => editProjectWith(projectWritesPostgres(tx), member, reference, data)),
    sqlite: (db, publish) => editProjectSqlite(db, publish, member, reference, data),
  });
