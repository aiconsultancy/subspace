import {
  and,
  type Column,
  eq,
  inArray,
  sql,
  type SQL,
  type SQLWrapper,
  type Table,
} from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { issueDocumentJoin, type IssueDocumentTables } from "../documents/issue-home";
import type { ReferenceIds } from "../../db/reference-ids";
import type { Member } from "../../identity";
import type { InitiativePolicy } from "../initiative-access/policy";
import type { WorkReferenceStore } from "./contract";

type Read = <A extends Record<string, unknown>>(
  query: SQL,
) => Effect.Effect<readonly A[], EffectDrizzleQueryError>;

type ReferenceTable = Table & {
  readonly organisationId: Column;
  readonly id: Column;
};
type ProjectReferenceTable = ReferenceTable & { readonly projectId: Column };

interface WorkReferenceTables extends IssueDocumentTables {
  readonly projects: ReferenceTable;
  readonly issues: ReferenceTable;
  readonly decisions: ProjectReferenceTable;
  readonly states: ProjectReferenceTable;
  readonly cycles: ProjectReferenceTable;
  readonly milestones: ProjectReferenceTable;
  readonly projectRepositories: Table & {
    readonly organisationId: Column;
    readonly repository: Column;
    readonly projectId: Column;
  };
}

type Scope = (
  member: Pick<Member, "organisationId">,
  policy: InitiativePolicy,
) => { readonly projects: SQLWrapper; readonly issues: SQLWrapper };

/** Share bounded SQL while using the caller's native tables and transaction. */
export function workReferenceStore(
  tables: WorkReferenceTables,
  read: Read,
  scope: Scope,
  referenceIds: ReferenceIds,
): WorkReferenceStore {
  return {
    visible: (member, policy, request) => {
      const org = member.organisationId;
      const ids = scope(member, policy);
      const visibleIds = (
        table: ReferenceTable,
        requested: readonly string[],
        projectId: Column,
        extra?: SQL,
      ) =>
        requested.length
          ? read<{ id: string }>(sql`
              SELECT ${table.id} AS id FROM ${table}
              WHERE ${and(
                eq(table.organisationId, org),
                inArray(table.id, requested),
                inArray(projectId, ids.projects),
                extra,
              )}
            `).pipe(Effect.map((rows) => rows.map(({ id }) => id)))
          : Effect.succeed([]);
      const {
        projects,
        issues,
        issueDocuments,
        documents,
        decisions,
        states,
        cycles,
        milestones,
        projectRepositories,
      } = tables;
      return Effect.all({
        projects: visibleIds(projects, request.projects, projects.id),
        issues: request.issues.length
          ? read<{ id: string }>(sql`
              SELECT ${issues.id} AS id FROM ${issues}
              WHERE ${and(referenceIds(issues.id, request.issues), inArray(issues.id, ids.issues))}
            `).pipe(Effect.map((rows) => rows.map(({ id }) => id)))
          : Effect.succeed([]),
        documents: request.documents.length
          ? read<{ id: string }>(sql`
              SELECT ${documents.id} AS id FROM ${documents}
              INNER JOIN ${issueDocuments} ON ${issueDocumentJoin(tables)}
              WHERE ${and(
                eq(documents.organisationId, org),
                inArray(documents.id, request.documents),
                inArray(issueDocuments.originalProjectId, ids.projects),
                inArray(documents.homeIssueId, ids.issues),
              )}
            `).pipe(Effect.map((rows) => rows.map(({ id }) => id)))
          : Effect.succeed([]),
        decisions: visibleIds(decisions, request.decisions, decisions.projectId),
        states: visibleIds(states, request.states, states.projectId),
        cycles: visibleIds(cycles, request.cycles, cycles.projectId),
        milestones: visibleIds(milestones, request.milestones, milestones.projectId),
        repositories:
          request.repositories.length && request.eventProjects.length
            ? read<{ name: string; projectId: string }>(sql`
                SELECT ${projectRepositories.repository} AS name,
                  ${projectRepositories.projectId} AS "projectId"
                FROM ${projectRepositories}
                WHERE ${and(
                  eq(projectRepositories.organisationId, org),
                  inArray(projectRepositories.repository, [...request.repositories]),
                  inArray(projectRepositories.projectId, request.eventProjects),
                )}
              `)
            : Effect.succeed([]),
      });
    },
  };
}
