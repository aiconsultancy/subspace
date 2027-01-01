import { and, asc, desc, eq, getColumns, inArray, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import { postgresIdArray } from "../../db/reference-ids";
import { type Member } from "../../identity";
import { readableProjectIds, type InitiativePolicy } from "../../initiative-policy";
import { mentionPeople } from "../../mentions";
import {
  comments,
  issueActivity,
  issueLabels,
  issueRelations,
  issues,
  issueWorkedBy,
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
  countedFacts,
  emptySnapshotFacts,
  maxProgressSamples,
  snapshotIssueIds,
  snapshotParentIds,
  snapshotPeopleIds,
  type IssueSnapshotFacts,
  type SnapshotDetail,
  type SnapshotCount,
  type SnapshotProgress,
  type SnapshotRow,
} from "./contract";
import { snapshotQueries, trackerProgressClassifications } from "./query";

type PgDatabase = (typeof Database)["Service"];
type ReadableProjects = ReturnType<typeof readableProjectIds>;

const tables = {
  issues,
  issueLabels,
  labels,
  comments,
  todos,
  issueRelations,
  states,
  pullRequestLinks,
  pullRequests,
  projectRepositories,
};

/** Binds the issues as arrays, as a cycle can hold more of them than one statement has parameters. */
export const snapshotCountsPostgres = (
  organisationId: string,
  ids: readonly string[],
  parents: readonly string[],
  visible: ReadableProjects | undefined,
) => snapshotQueries(tables, organisationId).counts(postgresIdArray, ids, parents, visible);

/**
 * The newest activity of each issue, by creation time and then ID. The import of a comment is not
 * one. Each issue takes one step from the end of its own entries in the index; to compare all
 * entries of a busy issue takes far longer. Its `data` is not scoped to the reader yet.
 */
export function readPostgresHeads(db: PgDatabase, organisationId: string, ids: readonly string[]) {
  const head = db
    .select()
    .from(issueActivity)
    .where(
      and(
        eq(issueActivity.organisationId, issues.organisationId),
        eq(issueActivity.issueId, issues.id),
        sql`(${issueActivity.kind} <> 'comment.created' or ${issueActivity.data}->>'imported' is null)`,
      ),
    )
    .orderBy(desc(issueActivity.createdAt), desc(issueActivity.id))
    .limit(1)
    .as("head");
  return db
    .select(getColumns(head))
    .from(issues)
    .crossJoinLateral(head)
    .where(and(eq(issues.organisationId, organisationId), inArray(issues.id, ids)));
}

export function readPostgresPulls(
  db: PgDatabase,
  organisationId: string,
  ids: readonly string[],
  scoped: boolean,
) {
  const { pulls } = snapshotQueries(tables, organisationId);
  return db
    .select({
      issueId: pullRequestLinks.issueId,
      kind: pullRequestLinks.kind,
      state: pullRequests.state,
      seen: pullRequests.lastObservedAt,
    })
    .from(pullRequestLinks)
    .innerJoin(pullRequests, pulls.join)
    .where(pulls.filter(ids, scoped));
}

function readPostgresIssueFacts(
  db: PgDatabase,
  member: Member,
  policy: InitiativePolicy | null,
  rows: readonly SnapshotRow[],
  ids: readonly string[],
  visible: ReadableProjects | undefined,
  detail?: SnapshotDetail,
) {
  return Effect.gen(function* () {
    if (!ids.length) return emptySnapshotFacts;
    const organisationId = member.organisationId;
    const facts = snapshotQueries(tables, organisationId);
    const parents = snapshotParentIds(rows, detail);
    const { rows: counts } = yield* db.execute<SnapshotCount>(
      snapshotCountsPostgres(organisationId, ids, parents, visible),
    );
    const labelIds = detail?.labelIds ? ids.filter((id) => id !== detail.issue.id) : ids;
    const labelRows = labelIds.length
      ? yield* db
          .select({ issueId: issueLabels.issueId, label: labels })
          .from(issueLabels)
          .innerJoin(labels, facts.labels.join)
          .where(facts.labels.filter(labelIds))
          .orderBy(asc(labels.name), asc(labels.id))
      : [];
    if (detail?.labelIds?.length) {
      const savedLabels = yield* db
        .select()
        .from(labels)
        .where(and(eq(labels.organisationId, organisationId), inArray(labels.id, detail.labelIds)))
        .orderBy(asc(labels.name), asc(labels.id));
      labelRows.push(...savedLabels.map((label) => ({ issueId: detail.issue.id, label })));
    }
    const heads = yield* readPostgresHeads(db, organisationId, ids);
    const projectByIssue = new Map(rows.map(({ issue }) => [issue.id, issue.projectId]));
    const safeActivity = yield* scopeWorkReferences(
      db,
      member,
      policy,
      heads.map(({ data, issueId }) => ({ data, projectId: projectByIssue.get(issueId) ?? null })),
    );
    const linkedPulls = yield* readPostgresPulls(db, organisationId, ids, policy !== null);
    return {
      workers: yield* db
        .select()
        .from(issueWorkedBy)
        .where(facts.workerFilter(issueWorkedBy, ids))
        .orderBy(asc(issueWorkedBy.createdAt), asc(issueWorkedBy.userId)),
      labels: labelRows,
      heads: heads.map((event, index) => ({ ...event, data: safeActivity[index]! })),
      pulls: linkedPulls,
      ...countedFacts(counts, visible ? undefined : parents),
    } satisfies IssueSnapshotFacts;
  });
}

/** Traverses active descendants in the database and returns at most `maxProgressSamples` per issue. */
export function readPostgresIssueProgress(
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
        count(*) filter (where ${trackerProgressClassifications.total})::int as total,
        count(*) filter (where ${trackerProgressClassifications.done})::int as done,
        count(*) filter (where ${trackerProgressClassifications.canceled})::int as canceled,
        count(*) filter (where ${trackerProgressClassifications.duplicate})::int as duplicate,
        coalesce(json_agg(json_build_object('id', id, 'stateType', state_type) order by rank)
          filter (where type = 'issue' and rank <= ${maxProgressSamples}), '[]'::json) as sample,
        count(*) filter (where type = 'issue') > ${maxProgressSamples} as "hasMore"
      from ranked group by root_id
    `);
    return rows;
  });
}

/** The policy must belong to the caller's read snapshot. */
export function issueSnapshotPostgres(
  db: PgDatabase,
  member: Member,
  rows: readonly SnapshotRow[],
  detail: SnapshotDetail | undefined,
  policy: InitiativePolicy | null,
) {
  return Effect.gen(function* () {
    const organisationId = member.organisationId;
    const ids = snapshotIssueIds(rows);
    const visible = policy ? readableProjectIds(member, policy) : undefined;
    const facts = yield* readPostgresIssueFacts(db, member, policy, rows, ids, visible, detail);
    const members = yield* mentionPeople(
      db,
      member,
      snapshotPeopleIds(rows, facts.heads, detail, facts.workers),
    );
    const progress = yield* readPostgresIssueProgress(db, organisationId, ids, visible);
    return assembleIssueSnapshot(facts, members, progress);
  });
}
