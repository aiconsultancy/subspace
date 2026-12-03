import { and, eq, exists, inArray, sql, type SQL } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import { isUuid } from "../../validation";
import type { DecisionFilterPlan } from "./contract";

type Tables = Pick<
  typeof postgres | typeof sqlite,
  "decisions" | "decisionRevisions" | "projects" | "users" | "issues" | "decisionIssues"
>;

/** Projections retain the supplied tables' native date and JSON codecs. */
export function decisionQueries<T extends Tables>(tables: T, organisationId: string) {
  const { decisions, decisionRevisions, projects, users, issues, decisionIssues } = tables;
  const summary: Pick<T["decisions"], "id" | "identifier" | "title" | "status"> = {
    id: tables.decisions.id,
    identifier: tables.decisions.identifier,
    title: tables.decisions.title,
    status: tables.decisions.status,
  };
  const links: Pick<T["decisionIssues"], "decisionId"> &
    Pick<T["issues"], "id" | "identifier" | "title" | "ownerId" | "projectId"> = {
    decisionId: tables.decisionIssues.decisionId,
    id: tables.issues.id,
    identifier: tables.issues.identifier,
    title: tables.issues.title,
    ownerId: tables.issues.ownerId,
    projectId: tables.issues.projectId,
  };
  const issueJoin = and(
    eq(issues.organisationId, organisationId),
    eq(issues.id, decisionIssues.issueId),
  );
  return {
    summary,
    links,
    revisions: (decisionId: string) =>
      and(
        eq(decisionRevisions.organisationId, organisationId),
        eq(decisionRevisions.decisionId, decisionId),
      ),
    scope: eq(decisions.organisationId, organisationId),
    projectJoin: and(
      eq(projects.organisationId, organisationId),
      eq(projects.id, decisions.projectId),
    ),
    actorJoin: and(eq(users.organisationId, organisationId), eq(users.id, decisions.recordedById)),
    issueJoin,
    filter: (
      { project, issue, madeByType, assigneeId }: DecisionFilterPlan,
      visibleProject: SQL | undefined,
      visibleIssue: SQL | undefined,
    ) =>
      and(
        eq(decisions.organisationId, organisationId),
        visibleProject,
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
                visibleIssue,
                "id" in issue
                  ? eq(issues.id, issue.id.toLowerCase())
                  : eq(issues.identifier, issue.identifier),
              )})`)
          : undefined,
      ),
    reference: (reference: string, project: string | undefined, visible: SQL | undefined) =>
      and(
        eq(decisions.organisationId, organisationId),
        visible,
        isUuid(reference)
          ? eq(decisions.id, reference.toLowerCase())
          : eq(decisions.identifier, reference.toUpperCase()),
        project ? eq(decisions.projectId, project.toLowerCase()) : undefined,
      ),
    linkedIssues: (ids: readonly string[], visible: SQL | undefined) =>
      and(
        eq(decisionIssues.organisationId, organisationId),
        inArray(decisionIssues.decisionId, [...ids]),
        visible,
      ),
    visibleIssueIds: (ids: readonly string[], visibleProjects: SQL | undefined) =>
      and(eq(issues.organisationId, organisationId), inArray(issues.id, [...ids]), visibleProjects),
  };
}
