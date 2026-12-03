import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { readableIssueIdsSqlite, readableProjectIdsSqlite } from "../initiative-access/sqlite";
import type { WorkReferenceStore } from "./contract";

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (ids: readonly string[]) => ids.map((id) => id.toLowerCase());

/** The SQLite work-reference reads, in the scope the policy computes. */
export function sqliteWorkReferenceStore(db: Pick<SqliteDatabase, "select">): WorkReferenceStore {
  return {
    visible: (member, policy, request) => {
      const org = member.organisationId;
      const projectIds = readableProjectIdsSqlite(db, member, policy);
      const issueIds = readableIssueIdsSqlite(db, member, policy);
      const ids = (rows: readonly { id: string }[]) => rows.map(({ id }) => id);
      const eventProjects = canonical(request.eventProjects);
      return Effect.all({
        projects: request.projects.length
          ? db
              .select({ id: sqlite.projects.id })
              .from(sqlite.projects)
              .where(
                and(
                  eq(sqlite.projects.organisationId, org),
                  inArray(sqlite.projects.id, canonical(request.projects)),
                  inArray(sqlite.projects.id, projectIds),
                ),
              )
              .pipe(Effect.map(ids))
          : Effect.succeed([]),
        documents: request.documents.length
          ? db
              .select({ id: sqlite.issueDocuments.id })
              .from(sqlite.issueDocuments)
              .where(
                and(
                  eq(sqlite.issueDocuments.organisationId, org),
                  inArray(sqlite.issueDocuments.id, canonical(request.documents)),
                  inArray(sqlite.issueDocuments.originalProjectId, projectIds),
                  inArray(sqlite.issueDocuments.issueId, issueIds),
                ),
              )
              .pipe(Effect.map(ids))
          : Effect.succeed([]),
        decisions: request.decisions.length
          ? db
              .select({ id: sqlite.decisions.id })
              .from(sqlite.decisions)
              .where(
                and(
                  eq(sqlite.decisions.organisationId, org),
                  inArray(sqlite.decisions.id, canonical(request.decisions)),
                  inArray(sqlite.decisions.projectId, projectIds),
                ),
              )
              .pipe(Effect.map(ids))
          : Effect.succeed([]),
        states: request.states.length
          ? db
              .select({ id: sqlite.states.id })
              .from(sqlite.states)
              .where(
                and(
                  eq(sqlite.states.organisationId, org),
                  inArray(sqlite.states.id, canonical(request.states)),
                  inArray(sqlite.states.projectId, projectIds),
                ),
              )
              .pipe(Effect.map(ids))
          : Effect.succeed([]),
        cycles: request.cycles.length
          ? db
              .select({ id: sqlite.cycles.id })
              .from(sqlite.cycles)
              .where(
                and(
                  eq(sqlite.cycles.organisationId, org),
                  inArray(sqlite.cycles.id, canonical(request.cycles)),
                  inArray(sqlite.cycles.projectId, projectIds),
                ),
              )
              .pipe(Effect.map(ids))
          : Effect.succeed([]),
        milestones: request.milestones.length
          ? db
              .select({ id: sqlite.milestones.id })
              .from(sqlite.milestones)
              .where(
                and(
                  eq(sqlite.milestones.organisationId, org),
                  inArray(sqlite.milestones.id, canonical(request.milestones)),
                  inArray(sqlite.milestones.projectId, projectIds),
                ),
              )
              .pipe(Effect.map(ids))
          : Effect.succeed([]),
        repositories:
          request.repositories.length && eventProjects.length
            ? db
                .select({
                  name: sqlite.projectRepositories.repository,
                  projectId: sqlite.projectRepositories.projectId,
                })
                .from(sqlite.projectRepositories)
                .where(
                  and(
                    eq(sqlite.projectRepositories.organisationId, org),
                    inArray(sqlite.projectRepositories.repository, [...request.repositories]),
                    inArray(sqlite.projectRepositories.projectId, eventProjects),
                  ),
                )
            : Effect.succeed([]),
      });
    },
  };
}
