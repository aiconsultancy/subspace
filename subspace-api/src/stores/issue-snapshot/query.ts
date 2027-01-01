import { and, eq, inArray, sql, type AnyColumn, type SQL } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import type { ReferenceIds } from "../../db/reference-ids";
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

  /** The organisation and issue-id scope shared by the label and worker reads. */
  const issueScope = (table: Scoped, ids: readonly string[]) =>
    and(eq(table.organisationId, organisationId), inArray(table.issueId, ids));

  /** A scoped reader sees a pull request only through a repository of a project that holds the issue. */
  const repositoryVisibility = sql`exists (select 1 from ${projectRepositories}
    join ${issues} on ${and(
      eq(issues.organisationId, organisationId),
      eq(issues.id, pullRequestLinks.issueId),
    )}
    where ${repositoryMapping(projectRepositories, organisationId, issues.projectId, pullRequests.repository)})`;

  /**
   * What takes one row for each issue, in one statement: its comments, its to-dos, that an open
   * issue blocks it, and, for a scoped reader, each parent that they can see. An issue without any
   * has no row.
   *
   * Two of the forms are for SQLite. The blocked IDs are made distinct on their own, or it reads
   * every blocking relation of the organisation. The parents are bound one by one, since with a
   * JSON list it walks every issue that a scoped member can see.
   */
  const counts = (
    includeIds: ReferenceIds,
    ids: readonly string[],
    parents: readonly string[],
    visible: SQL | undefined,
  ) => {
    const visibleIssue = and(
      eq(issues.organisationId, organisationId),
      visible && inArray(issues.projectId, visible),
    );
    const belongs = (table: { organisationId: AnyColumn }, issueId: AnyColumn) =>
      and(eq(table.organisationId, organisationId), includeIds(issueId, ids));
    return sql`
      select ${comments.issueId} as "issueId", 'comment' as fact,
        cast(count(*) as integer) as total, 0 as done
      from ${comments}
      where ${belongs(comments, comments.issueId)} and ${comments.deletedAt} is null
        and not ${commentRootIsArchived(comments)}
      group by ${comments.issueId}
      union all
      select ${todos.issueId}, 'todo', cast(count(*) as integer),
        cast(count(${todos.doneAt}) as integer)
      from ${todos}
      where ${belongs(todos, todos.issueId)}
      group by ${todos.issueId}
      union all
      select id, 'blocker', 1, 0 from (
        select distinct ${issueRelations.targetId} as id
        from ${issueRelations}
        join ${issues} on ${issues.id} = ${issueRelations.sourceId} and ${visibleIssue}
        join ${states} on ${and(
          eq(states.organisationId, organisationId),
          eq(states.id, issues.stateId),
          eq(states.projectId, issues.projectId),
        )}
        where ${belongs(issueRelations, issueRelations.targetId)}
          and ${issueRelations.kind} = 'blocks' and ${issues.archivedAt} is null
          and ${states.type} not in ('completed', 'canceled', 'duplicate')
      ) as blocked
      ${
        visible
          ? sql`union all
      select ${issues.id}, 'parent', 1, 0
      from ${issues}
      where ${visibleIssue} and ${inArray(issues.id, [...parents])}`
          : sql.empty()
      }
    `;
  };

  /**
   * The newest activity of each issue, by creation time and then ID. The import of a comment is
   * not one. Each issue takes one step from the end of its own entries in the index; to compare
   * all entries of a busy issue takes far longer.
   */
  const newestActivity = (ids: readonly string[]) => sql`${issueActivity.id} in (select (
      select entry.id from ${issueActivity} as entry
      where entry.organisation_id = ${issues.organisationId} and entry.issue_id = ${issues.id}
        and (entry.kind <> 'comment.created' or entry.data->>'imported' is null)
      order by entry.created_at desc, entry.id desc limit 1
    ) from ${issues}
    where ${and(eq(issues.organisationId, organisationId), inArray(issues.id, [...ids]))})`;

  return {
    counts,
    newestActivity,
    labels: {
      join: and(eq(labels.organisationId, organisationId), eq(labels.id, issueLabels.labelId)),
      filter: (ids: readonly string[]) => issueScope(issueLabels, ids),
    },
    workerFilter: (workers: Scoped, ids: readonly string[]) => issueScope(workers, ids),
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
