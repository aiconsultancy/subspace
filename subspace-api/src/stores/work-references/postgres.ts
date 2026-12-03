import { and, eq, inArray } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { readableIssueIds, readableProjectIds } from "../../initiative-policy";
import {
  cycles,
  decisions,
  issueDocuments,
  milestones,
  projectRepositories,
  projects,
  states,
} from "../../schema";
import type { WorkReferenceStore } from "./contract";

/** The PostgreSQL work-reference reads, in the scope the policy computes. */
export function postgresWorkReferenceStore(db: EffectPgDatabase): WorkReferenceStore {
  return {
    visible: (member, policy, request) => {
      const org = member.organisationId;
      const projectIds = readableProjectIds(db, member, policy);
      const issueIds = readableIssueIds(db, member, policy);
      const ids = (rows: readonly { id: string }[]) => rows.map(({ id }) => id);
      return Effect.all({
        projects: request.projects.length
          ? db
              .select({ id: projects.id })
              .from(projects)
              .where(
                and(
                  eq(projects.organisationId, org),
                  inArray(projects.id, [...request.projects]),
                  inArray(projects.id, projectIds),
                ),
              )
              .pipe(Effect.map(ids))
          : Effect.succeed([]),
        documents: request.documents.length
          ? db
              .select({ id: issueDocuments.id })
              .from(issueDocuments)
              .where(
                and(
                  eq(issueDocuments.organisationId, org),
                  inArray(issueDocuments.id, [...request.documents]),
                  inArray(issueDocuments.originalProjectId, projectIds),
                  inArray(issueDocuments.issueId, issueIds),
                ),
              )
              .pipe(Effect.map(ids))
          : Effect.succeed([]),
        decisions: request.decisions.length
          ? db
              .select({ id: decisions.id })
              .from(decisions)
              .where(
                and(
                  eq(decisions.organisationId, org),
                  inArray(decisions.id, [...request.decisions]),
                  inArray(decisions.projectId, projectIds),
                ),
              )
              .pipe(Effect.map(ids))
          : Effect.succeed([]),
        states: request.states.length
          ? db
              .select({ id: states.id })
              .from(states)
              .where(
                and(
                  eq(states.organisationId, org),
                  inArray(states.id, [...request.states]),
                  inArray(states.projectId, projectIds),
                ),
              )
              .pipe(Effect.map(ids))
          : Effect.succeed([]),
        cycles: request.cycles.length
          ? db
              .select({ id: cycles.id })
              .from(cycles)
              .where(
                and(
                  eq(cycles.organisationId, org),
                  inArray(cycles.id, [...request.cycles]),
                  inArray(cycles.projectId, projectIds),
                ),
              )
              .pipe(Effect.map(ids))
          : Effect.succeed([]),
        milestones: request.milestones.length
          ? db
              .select({ id: milestones.id })
              .from(milestones)
              .where(
                and(
                  eq(milestones.organisationId, org),
                  inArray(milestones.id, [...request.milestones]),
                  inArray(milestones.projectId, projectIds),
                ),
              )
              .pipe(Effect.map(ids))
          : Effect.succeed([]),
        repositories:
          request.repositories.length && request.eventProjects.length
            ? db
                .select({
                  name: projectRepositories.repository,
                  projectId: projectRepositories.projectId,
                })
                .from(projectRepositories)
                .where(
                  and(
                    eq(projectRepositories.organisationId, org),
                    inArray(projectRepositories.repository, [...request.repositories]),
                    inArray(projectRepositories.projectId, [...request.eventProjects]),
                  ),
                )
            : Effect.succeed([]),
      });
    },
  };
}
