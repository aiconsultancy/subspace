import { and, eq, inArray, isNull, sql, type AnyColumn, type SQL } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import { commentRootIsArchived } from "../issue-comments/query";
import { repositoryMapping } from "../github-read-settings/query";

/** The native tables whose joins, scopes and visibility the snapshot readers share. */
type Tables = Pick<
  typeof postgres | typeof sqlite,
  | "issues"
  | "issueLabels"
  | "labels"
  | "comments"
  | "todos"
  | "issueActivity"
  | "issueRelations"
  | "states"
  | "pullRequestLinks"
  | "pullRequests"
  | "projectRepositories"
>;

type Scoped = { readonly organisationId: AnyColumn; readonly issueId: AnyColumn };

/** Classifications of ranked descendants; trackers themselves never contribute to progress. */
export const trackerProgressClassifications = {
  total: sql`type = 'issue' and state_type not in ('canceled', 'duplicate')`,
  done: sql`type = 'issue' and state_type = 'completed'`,
  canceled: sql`type = 'issue' and state_type = 'canceled'`,
  duplicate: sql`type = 'issue' and state_type = 'duplicate'`,
};

/**
 * Query definitions for the snapshot facts, bound to one engine's native
 * tables so dates, booleans and identifiers keep its column codecs.
 */
export function snapshotQueries(schema: Tables, organisationId: string) {
  const {
    issues,
    issueLabels,
    labels,
    comments,
    todos,
    issueActivity,
    issueRelations,
    states,
    pullRequestLinks,
    pullRequests,
    projectRepositories,
  } = schema;

  /** The organisation and issue-id scope shared by the label, comment, todo and head reads. */
  const issueScope = (table: Scoped, ids: readonly string[]) =>
    and(eq(table.organisationId, organisationId), inArray(table.issueId, ids));

  /** A scoped reader sees a pull request only through a repository of a project that holds the issue. */
  const repositoryVisibility = sql`exists (select 1 from ${projectRepositories}
    join ${issues} on ${and(
      eq(issues.organisationId, organisationId),
      eq(issues.id, pullRequestLinks.issueId),
    )}
    where ${repositoryMapping(projectRepositories, organisationId, issues.projectId, pullRequests.repository)})`;

  return {
    parents: (ids: readonly string[], visible: SQL | undefined) =>
      and(
        eq(issues.organisationId, organisationId),
        inArray(issues.id, ids),
        visible === undefined ? undefined : inArray(issues.projectId, visible),
      ),
    labels: {
      join: and(eq(labels.organisationId, organisationId), eq(labels.id, issueLabels.labelId)),
      filter: (ids: readonly string[]) => issueScope(issueLabels, ids),
    },
    commentFilter: (ids: readonly string[]) =>
      and(
        issueScope(comments, ids),
        isNull(comments.deletedAt),
        sql`not ${commentRootIsArchived(comments)}`,
      ),
    workerFilter: (workers: Scoped, ids: readonly string[]) => issueScope(workers, ids),
    todoFilter: (ids: readonly string[]) => issueScope(todos, ids),
    headFilter: (ids: readonly string[]) => issueScope(issueActivity, ids),
    blocked: {
      issueJoin: and(
        eq(issues.organisationId, organisationId),
        eq(issues.id, issueRelations.sourceId),
      ),
      stateJoin: and(
        eq(states.organisationId, organisationId),
        eq(states.id, issues.stateId),
        eq(states.projectId, issues.projectId),
      ),
      filter: (ids: readonly string[], visible: SQL | undefined) =>
        and(
          eq(issueRelations.organisationId, organisationId),
          inArray(issueRelations.targetId, ids),
          eq(issueRelations.kind, "blocks"),
          visible === undefined ? undefined : inArray(issues.projectId, visible),
          isNull(issues.archivedAt),
          sql`${states.type} not in ('completed', 'canceled', 'duplicate')`,
        ),
    },
    pulls: {
      join: and(
        eq(pullRequests.organisationId, organisationId),
        eq(pullRequests.id, pullRequestLinks.pullRequestId),
      ),
      filter: (ids: readonly string[], scoped: boolean) =>
        and(
          eq(pullRequestLinks.organisationId, organisationId),
          inArray(pullRequestLinks.issueId, ids),
          eq(pullRequestLinks.active, true),
          scoped ? repositoryVisibility : undefined,
        ),
    },
  };
}

export type SnapshotQueries = ReturnType<typeof snapshotQueries>;
