import type { Column, SQL } from "drizzle-orm";
import type { SqliteDatabase } from "../../db/sqlite";
import {
  cycles,
  decisions,
  issueDocuments,
  milestones,
  projectRepositories,
  projects,
  states,
} from "../../db/sqlite-schema";
import { readableIssueIdsSqlite, readableProjectIdsSqlite } from "../initiative-access/sqlite";
import { workReferenceStore } from "./query";

type ReferenceTable =
  | typeof projects
  | typeof issueDocuments
  | typeof decisions
  | typeof states
  | typeof cycles
  | typeof milestones;

export function sqliteWorkReferenceStore(db: Pick<SqliteDatabase, "select">) {
  const source = (table: ReferenceTable, projectId: Column) => ({
    id: table.id,
    organisationId: table.organisationId,
    projectId,
    select: (where: SQL | undefined) => db.select({ id: table.id }).from(table).where(where),
  });
  return workReferenceStore(
    {
      projects: source(projects, projects.id),
      documents: {
        ...source(issueDocuments, issueDocuments.originalProjectId),
        issueId: issueDocuments.issueId,
      },
      decisions: source(decisions, decisions.projectId),
      states: source(states, states.projectId),
      cycles: source(cycles, cycles.projectId),
      milestones: source(milestones, milestones.projectId),
      repositories: {
        organisationId: projectRepositories.organisationId,
        projectId: projectRepositories.projectId,
        repository: projectRepositories.repository,
        select: (where) =>
          db
            .select({
              name: projectRepositories.repository,
              projectId: projectRepositories.projectId,
            })
            .from(projectRepositories)
            .where(where),
      },
    },
    (member, policy) => ({
      projects: readableProjectIdsSqlite(member, policy),
      issues: readableIssueIdsSqlite(member, policy),
    }),
  );
}
