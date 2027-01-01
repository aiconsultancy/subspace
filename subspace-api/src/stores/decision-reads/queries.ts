import { and, eq, exists, inArray, not, sql, type SQL } from "drizzle-orm";
import { approvalDecision } from "../decision-access/query";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import { isUuid } from "../../validation";
import { issueByReference } from "../issue-lookup/query";
import type { DecisionFilterPlan, DecisionScope } from "./contract";

type Tables = Pick<
  typeof postgres | typeof sqlite,
  | "decisions"
  | "decisionRevisions"
  | "projects"
  | "users"
  | "issues"
  | "issueAliases"
  | "decisionIssues"
>;

/**
 * Scalar reads share SQL; full decision and revision rows keep native codecs. A service identity's
 * reads see its project's decisions only, never an approval decision, whose title, text and target
 * name issues and documents, and no issues.
 */
export function decisionQueries(
  tables: Tables,
  reader: Pick<DecisionScope, "organisationId" | "service">,
) {
  const { decisions, decisionRevisions, projects, users, issues, decisionIssues } = tables;
  const { organisationId, service } = reader;
  const confined = service
    ? and(eq(decisions.projectId, service.projectId), not(approvalDecision(decisions.choices)))
    : undefined;
  const issuesHidden = service ? sql`false` : undefined;
  const issueJoin = and(
    eq(issues.organisationId, organisationId),
    eq(issues.id, decisionIssues.issueId),
  );
  return {
    revisions: (decisionId: string) =>
      and(
        eq(decisionRevisions.organisationId, organisationId),
        eq(decisionRevisions.decisionId, decisionId),
      ),
    projectJoin: and(
      eq(projects.organisationId, organisationId),
      eq(projects.id, decisions.projectId),
    ),
    actorJoin: and(eq(users.organisationId, organisationId), eq(users.id, decisions.recordedById)),
    filter: (
      { project, projectIds, issue, madeByType, assigneeId }: DecisionFilterPlan,
      visibleProject: SQL | undefined,
      visibleIssue: SQL | undefined,
    ) =>
      and(
        eq(decisions.organisationId, organisationId),
        confined,
        visibleProject,
        projectIds ? inArray(decisions.projectId, [...projectIds]) : undefined,
        project
          ? "id" in project
            ? eq(decisions.projectId, project.id.toLowerCase())
            : eq(projects.key, project.key)
          : undefined,
        assigneeId ? eq(decisions.assigneeId, assigneeId.toLowerCase()) : undefined,
        madeByType ? eq(decisions.madeByType, madeByType) : undefined,
        issue
          ? exists(sql`(select ${decisionIssues.issueId}
              from ${decisionIssues} inner join ${issues} on ${issueJoin}
              where ${and(
                eq(decisionIssues.organisationId, organisationId),
                eq(decisionIssues.decisionId, decisions.id),
                issuesHidden,
                visibleIssue,
                issueByReference(tables, organisationId, issue),
              )})`)
          : undefined,
      ),
    reference: (
      reference: string | string[],
      project: string | undefined,
      visible: SQL | undefined,
    ) =>
      and(
        eq(decisions.organisationId, organisationId),
        confined,
        visible,
        Array.isArray(reference)
          ? inArray(decisions.id, reference)
          : isUuid(reference)
            ? eq(decisions.id, reference.toLowerCase())
            : eq(decisions.identifier, reference.toUpperCase()),
        project ? eq(decisions.projectId, project.toLowerCase()) : undefined,
      ),
    linkedIssues: (ids: readonly string[], visible: SQL | undefined, identifierOrder: SQL) => sql`
      select ${decisionIssues.decisionId} as "decisionId",
        ${issues.id} as id, ${issues.identifier} as identifier, ${issues.title} as title,
        ${issues.ownerId} as "ownerId", ${issues.projectId} as "projectId"
      from ${decisionIssues}
      inner join ${issues} on ${issueJoin}
      where ${and(
        eq(decisionIssues.organisationId, organisationId),
        inArray(decisionIssues.decisionId, [...ids]),
        issuesHidden,
        visible,
      )}
      order by ${identifierOrder}, ${issues.id}
    `,
    relatedSummaries: (ids: readonly string[], visible: SQL | undefined) => sql`
      select ${decisions.id} as id, ${decisions.identifier} as identifier,
        ${decisions.title} as title, ${decisions.status} as status
      from ${decisions}
      where ${and(
        eq(decisions.organisationId, organisationId),
        inArray(decisions.id, [...ids]),
        confined,
        visible,
      )}
    `,
    visibleIssueIds: (ids: readonly string[], visibleProjects: SQL | undefined) => sql`
      select ${issues.id} as id from ${issues}
      where ${and(eq(issues.organisationId, organisationId), inArray(issues.id, [...ids]), issuesHidden, visibleProjects)}
    `,
  };
}
