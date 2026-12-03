import { and, asc, desc, eq, exists, inArray, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import { type Member } from "../../identity";
import {
  readableProjectIds,
  scopedInitiativePolicy,
  type InitiativePolicy,
} from "../../initiative-policy";
import { mentionPeople } from "../../mentions";
import {
  comments,
  issueActivity,
  issueLabels,
  issueRelations,
  issues,
  labels,
  projectRepositories,
  pullRequestLinks,
  pullRequests,
  states,
  todos,
} from "../../schema";
import { scopeWorkReferences } from "../../work-references";
import {
  assembleIssueSnapshot,
  emptySnapshotFacts,
  maxProgressSamples,
  snapshotIssueIds,
  snapshotParentIds,
  snapshotPeopleIds,
  type IssueSnapshotFacts,
  type SnapshotProgress,
  type SnapshotRow,
} from "./contract";

type PgDatabase = (typeof Database)["Service"];
type ReadableProjects = ReturnType<typeof readableProjectIds>;

function readPostgresIssueFacts(
  db: PgDatabase,
  member: Member,
  policy: InitiativePolicy | null,
  rows: readonly SnapshotRow[],
  ids: readonly string[],
  visible: ReadableProjects | undefined,
) {
  return Effect.gen(function* () {
    if (!ids.length) return emptySnapshotFacts;
    const organisationId = member.organisationId;
    const parents = snapshotParentIds(rows);
    const visibleParents =
      visible && parents.length
        ? (yield* db
            .select({ id: issues.id })
            .from(issues)
            .where(
              and(
                eq(issues.organisationId, organisationId),
                inArray(issues.id, parents),
                inArray(issues.projectId, visible),
              ),
            )).map(({ id }) => id)
        : parents;
    const labelRows = yield* db
      .select({ issueId: issueLabels.issueId, label: labels })
      .from(issueLabels)
      .innerJoin(
        labels,
        and(eq(labels.organisationId, organisationId), eq(labels.id, issueLabels.labelId)),
      )
      .where(and(eq(issueLabels.organisationId, organisationId), inArray(issueLabels.issueId, ids)))
      .orderBy(asc(labels.name), asc(labels.id));
    const counting = yield* db
      .select({ issueId: comments.issueId, count: sql<number>`count(*)::int` })
      .from(comments)
      .where(
        and(
          eq(comments.organisationId, organisationId),
          inArray(comments.issueId, ids),
          isNull(comments.deletedAt),
        ),
      )
      .groupBy(comments.issueId);
    const todoStats = yield* db
      .select({
        issueId: todos.issueId,
        total: sql<number>`count(*)::int`,
        done: sql<number>`count(${todos.doneAt})::int`,
      })
      .from(todos)
      .where(and(eq(todos.organisationId, organisationId), inArray(todos.issueId, ids)))
      .groupBy(todos.issueId);
    const heads = yield* db
      .selectDistinctOn([issueActivity.issueId])
      .from(issueActivity)
      .where(
        and(eq(issueActivity.organisationId, organisationId), inArray(issueActivity.issueId, ids)),
      )
      .orderBy(asc(issueActivity.issueId), desc(issueActivity.createdAt), desc(issueActivity.id));
    const projectByIssue = new Map(rows.map(({ issue }) => [issue.id, issue.projectId]));
    const safeActivity = yield* scopeWorkReferences(
      db,
      member,
      policy,
      heads.map(({ data, issueId }) => ({ data, projectId: projectByIssue.get(issueId) ?? null })),
    );
    const blocked = yield* db
      .selectDistinct({ id: issueRelations.targetId })
      .from(issueRelations)
      .innerJoin(
        issues,
        and(eq(issues.organisationId, organisationId), eq(issues.id, issueRelations.sourceId)),
      )
      .innerJoin(
        states,
        and(
          eq(states.organisationId, organisationId),
          eq(states.id, issues.stateId),
          eq(states.projectId, issues.projectId),
        ),
      )
      .where(
        and(
          eq(issueRelations.organisationId, organisationId),
          inArray(issueRelations.targetId, ids),
          eq(issueRelations.kind, "blocks"),
          visible ? inArray(issues.projectId, visible) : undefined,
          isNull(issues.archivedAt),
          sql`${states.type} not in ('completed', 'canceled', 'duplicate')`,
        ),
      );
    const linkedPulls = yield* db
      .select({
        issueId: pullRequestLinks.issueId,
        kind: pullRequestLinks.kind,
        state: pullRequests.state,
        seen: pullRequests.lastObservedAt,
      })
      .from(pullRequestLinks)
      .innerJoin(
        pullRequests,
        and(
          eq(pullRequests.organisationId, organisationId),
          eq(pullRequests.id, pullRequestLinks.pullRequestId),
        ),
      )
      .where(
        and(
          eq(pullRequestLinks.organisationId, organisationId),
          inArray(pullRequestLinks.issueId, ids),
          eq(pullRequestLinks.active, true),
          policy
            ? exists(
                db
                  .select({ id: projectRepositories.projectId })
                  .from(projectRepositories)
                  .innerJoin(
                    issues,
                    and(
                      eq(issues.organisationId, organisationId),
                      eq(issues.id, pullRequestLinks.issueId),
                      eq(issues.projectId, projectRepositories.projectId),
                    ),
                  )
                  .where(
                    and(
                      eq(projectRepositories.organisationId, organisationId),
                      eq(projectRepositories.repository, pullRequests.repository),
                    ),
                  ),
              )
            : undefined,
        ),
      );
    return {
      labels: labelRows,
      comments: counting,
      todos: todoStats,
      heads: heads.map((event, index) => ({ ...event, data: safeActivity[index]! })),
      blocked: blocked.map(({ id }) => id),
      pulls: linkedPulls,
      visibleParents,
    } satisfies IssueSnapshotFacts;
  });
}

/** Traverses active descendants in the database and returns at most `maxProgressSamples` per issue. */
function readPostgresIssueProgress(
  db: PgDatabase,
  organisationId: string,
  ids: readonly string[],
  visible: ReadableProjects | undefined,
) {
  return Effect.gen(function* () {
    if (!ids.length) return [];
    const { rows } = yield* db.execute<SnapshotProgress>(sql`
      with recursive descendants(root_id, id, project_id, state_id, type, depth) as (
        select parent_id, id, project_id, state_id, type, 1
        from ${issues}
        where ${and(eq(issues.organisationId, organisationId), inArray(issues.parentId, ids), isNull(issues.archivedAt), visible ? inArray(issues.projectId, visible) : undefined)}
        union all
        select tree.root_id, child.id, child.project_id, child.state_id, child.type, tree.depth + 1
        from descendants tree
        join ${issues} child on child.parent_id = tree.id
        where child.organisation_id = ${organisationId} and child.archived_at is null
          ${visible ? sql`and child.project_id in (${visible})` : sql.empty()}
      ) cycle id set cyclic using traversal,
      ranked as (
        select tree.root_id, tree.id, tree.type, workflow.type as state_type,
          row_number() over (partition by tree.root_id, tree.type order by tree.depth, tree.id) as rank
        from descendants tree
        join ${states} workflow on workflow.organisation_id = ${organisationId}
          and workflow.project_id = tree.project_id and workflow.id = tree.state_id
        where not tree.cyclic
      )
      select root_id as "issueId",
        count(*) filter (where type = 'issue' and state_type not in ('canceled', 'duplicate'))::int as total,
        count(*) filter (where type = 'issue' and state_type = 'completed')::int as done,
        count(*) filter (where type = 'issue' and state_type = 'canceled')::int as canceled,
        count(*) filter (where type = 'issue' and state_type = 'duplicate')::int as duplicate,
        coalesce(json_agg(json_build_object('id', id, 'stateType', state_type) order by rank)
          filter (where type = 'issue' and rank <= ${maxProgressSamples}), '[]'::json) as sample,
        count(*) filter (where type = 'issue') > ${maxProgressSamples} as "hasMore"
      from ranked group by root_id
    `);
    return rows;
  });
}

export function issueSnapshotPostgres(
  db: PgDatabase,
  member: Member,
  rows: readonly SnapshotRow[],
  detail?: SnapshotRow,
) {
  return Effect.gen(function* () {
    const organisationId = member.organisationId;
    const ids = snapshotIssueIds(rows);
    const policy = yield* scopedInitiativePolicy(db, member);
    const visible = policy ? readableProjectIds(db, member, policy) : undefined;
    const facts = yield* readPostgresIssueFacts(db, member, policy, rows, ids, visible);
    const members = yield* mentionPeople(db, member, snapshotPeopleIds(rows, facts.heads, detail));
    const progress = yield* readPostgresIssueProgress(db, organisationId, ids, visible);
    return assembleIssueSnapshot(facts, members, progress);
  });
}
