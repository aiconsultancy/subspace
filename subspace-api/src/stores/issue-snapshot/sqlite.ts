import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { Effect, Schema } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { mentionPeopleSqlite } from "../mention-people/sqlite";
import type { InitiativePolicy } from "../initiative-access/policy";
import {
  readableProjectIdsSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import {
  assembleIssueSnapshot,
  emptySnapshotFacts,
  maxProgressSamples,
  snapshotIssueIds,
  snapshotParentIds,
  snapshotPeopleIds,
  type IssueSnapshotFacts,
  type SnapshotDetail,
  type SnapshotProgress,
  type SnapshotRow,
} from "./contract";
import { scopeWorkReferencesWith } from "../../work-references";
import { sqliteWorkReferenceStore } from "../work-references/sqlite";
import { snapshotQueries, trackerProgressClassifications, type SnapshotQueries } from "./query";

type SqliteReader = Pick<SqliteDatabase, "select" | "selectDistinct" | "all">;
type ReadableProjects = ReturnType<typeof readableProjectIdsSqlite>;

// SQLite's bound-variable limit is 999 on older builds. Each read binds one value per id.
const readBatch = 400;

function batchesOf(ids: readonly string[]) {
  const batches: string[][] = [];
  for (let start = 0; start < ids.length; start += readBatch)
    batches.push(ids.slice(start, start + readBatch));
  return batches;
}

function forBatches<T, E, R>(
  ids: readonly string[],
  read: (batch: readonly string[]) => Effect.Effect<readonly T[], E, R>,
) {
  return Effect.map(Effect.forEach(batchesOf(ids), read), (parts) => parts.flat());
}

function labelRows(db: SqliteReader, facts: SnapshotQueries, batch: readonly string[]) {
  return db
    .select({ issueId: sqlite.issueLabels.issueId, label: sqlite.labels })
    .from(sqlite.issueLabels)
    .innerJoin(sqlite.labels, facts.labels.join)
    .where(facts.labels.filter(batch))
    .orderBy(sql`${sqlite.labels.name} collate binary`, asc(sqlite.labels.id));
}

function commentRows(db: SqliteReader, facts: SnapshotQueries, batch: readonly string[]) {
  return db
    .select({ issueId: sqlite.comments.issueId, count: sql<number>`count(*)` })
    .from(sqlite.comments)
    .where(facts.commentFilter(batch))
    .groupBy(sqlite.comments.issueId);
}

function todoRows(db: SqliteReader, facts: SnapshotQueries, batch: readonly string[]) {
  return db
    .select({
      issueId: sqlite.todos.issueId,
      total: sql<number>`count(*)`,
      done: sql<number>`count(${sqlite.todos.doneAt})`,
    })
    .from(sqlite.todos)
    .where(facts.todoFilter(batch))
    .groupBy(sqlite.todos.issueId);
}

/** The newest activity per issue, by creation time and then ID, as PostgreSQL's DISTINCT ON picks it. */
export function headRowsQuery(db: SqliteReader, facts: SnapshotQueries, batch: readonly string[]) {
  const other = alias(sqlite.issueActivity, "other");
  return db
    .select()
    .from(sqlite.issueActivity)
    .where(
      and(
        facts.headFilter(batch),
        eq(
          sqlite.issueActivity.id,
          db
            .select({ id: other.id })
            .from(other)
            .where(
              and(
                eq(other.organisationId, sqlite.issueActivity.organisationId),
                eq(other.issueId, sqlite.issueActivity.issueId),
                // Keep the ordered lookup on the covering head index. Only candidates
                // for the latest entry need a primary-key check for import bookkeeping.
                sql`not exists (select 1 from ${sqlite.issueActivity} as imported
                   where imported.id = ${other.id} and imported.organisation_id = ${other.organisationId}
                   and imported.kind = 'comment.created'
                   and imported.data->>'imported' is not null)`,
              ),
            )
            .orderBy(desc(other.createdAt), desc(other.id))
            .limit(1),
        ),
      ),
    );
}

function blockedRows(
  db: SqliteReader,
  facts: SnapshotQueries,
  batch: readonly string[],
  visible: ReadableProjects | undefined,
) {
  return db
    .selectDistinct({ id: sqlite.issueRelations.targetId })
    .from(sqlite.issueRelations)
    .innerJoin(sqlite.issues, facts.blocked.issueJoin)
    .innerJoin(sqlite.states, facts.blocked.stateJoin)
    .where(facts.blocked.filter(batch, visible));
}

function pullRows(
  db: SqliteReader,
  facts: SnapshotQueries,
  batch: readonly string[],
  scoped: boolean,
) {
  return db
    .select({
      issueId: sqlite.pullRequestLinks.issueId,
      kind: sqlite.pullRequestLinks.kind,
      state: sqlite.pullRequests.state,
      seen: sqlite.pullRequests.lastObservedAt,
    })
    .from(sqlite.pullRequestLinks)
    .innerJoin(sqlite.pullRequests, facts.pulls.join)
    .where(facts.pulls.filter(batch, scoped));
}

function readSqliteIssueFacts(
  db: SqliteReader,
  member: Member,
  policy: InitiativePolicy | null,
  rows: readonly SnapshotRow[],
  ids: readonly string[],
  detail?: SnapshotDetail,
) {
  return Effect.gen(function* () {
    if (!ids.length) return emptySnapshotFacts;
    const organisationId = member.organisationId;
    const visible = policy ? readableProjectIdsSqlite(member, policy) : undefined;
    const facts = snapshotQueries(sqlite, organisationId);
    const parents = snapshotParentIds(rows, detail);
    const visibleParents =
      visible && parents.length
        ? (yield* db
            .select({ id: sqlite.issues.id })
            .from(sqlite.issues)
            .where(facts.parents(parents, visible))).map(({ id }) => id)
        : parents;
    const heads = yield* forBatches(ids, (batch) => headRowsQuery(db, facts, batch));
    const projectByIssue = new Map(rows.map(({ issue }) => [issue.id, issue.projectId]));
    const safeActivity = yield* scopeWorkReferencesWith(
      sqliteWorkReferenceStore(db),
      member,
      policy,
      heads.map(({ data, issueId }) => ({ data, projectId: projectByIssue.get(issueId) ?? null })),
    );
    const labelIds = detail?.labelIds ? ids.filter((id) => id !== detail.issue.id) : ids;
    const labels = yield* forBatches(labelIds, (batch) => labelRows(db, facts, batch));
    if (detail?.labelIds?.length) {
      const savedLabels = yield* db
        .select()
        .from(sqlite.labels)
        .where(
          and(
            eq(sqlite.labels.organisationId, organisationId),
            inArray(sqlite.labels.id, detail.labelIds),
          ),
        )
        .orderBy(sql`${sqlite.labels.name} collate binary`, asc(sqlite.labels.id));
      labels.push(...savedLabels.map((label) => ({ issueId: detail.issue.id, label })));
    }
    return {
      workers: yield* forBatches(ids, (batch) =>
        db
          .select()
          .from(sqlite.issueWorkedBy)
          .where(facts.workerFilter(sqlite.issueWorkedBy, batch))
          .orderBy(asc(sqlite.issueWorkedBy.createdAt), asc(sqlite.issueWorkedBy.userId)),
      ),
      labels,
      comments: yield* forBatches(ids, (batch) => commentRows(db, facts, batch)),
      todos: yield* forBatches(ids, (batch) => todoRows(db, facts, batch)),
      heads: heads.map((event, index) => ({ ...event, data: safeActivity[index]! })),
      blocked: (yield* forBatches(ids, (batch) => blockedRows(db, facts, batch, visible))).map(
        ({ id }) => id,
      ),
      pulls: yield* forBatches(ids, (batch) => pullRows(db, facts, batch, policy !== null)),
      visibleParents,
    } satisfies IssueSnapshotFacts;
  });
}

// Each row carries its own ancestor path, as PostgreSQL's CYCLE clause does. A row whose ID is
// already on its path is a cycle: it is not emitted and does not recurse. A node under two roots
// is therefore counted under both.
function trackerRanking(
  organisationId: string,
  ids: readonly string[],
  visible?: ReadableProjects,
) {
  return sql`
    descendants(root_id, id, project_id, state_id, type, depth, path) as (
      select parent_id, id, project_id, state_id, type, 1, '/' || id || '/'
      from ${sqlite.issues}
      where ${and(eq(sqlite.issues.organisationId, organisationId), inArray(sqlite.issues.parentId, ids), isNull(sqlite.issues.archivedAt), visible ? inArray(sqlite.issues.projectId, visible) : undefined)}
      union all
      select tree.root_id, child.id, child.project_id, child.state_id, child.type, tree.depth + 1,
        tree.path || child.id || '/'
      from descendants tree
      join ${sqlite.issues} child on child.parent_id = tree.id
      where child.organisation_id = ${organisationId} and child.archived_at is null
        and instr(tree.path, '/' || child.id || '/') = 0
        ${visible ? sql`and child.project_id in (${visible})` : sql.empty()}
    ),
    ranked as (
      select tree.root_id, tree.id, tree.type, workflow.type as state_type,
        row_number() over (partition by tree.root_id, tree.type order by tree.depth, tree.id) as rank
      from descendants tree
      join ${sqlite.states} workflow on workflow.organisation_id = ${organisationId}
        and workflow.project_id = tree.project_id and workflow.id = tree.state_id
    )
  `;
}

type ProgressRow = Omit<SnapshotProgress, "sample" | "hasMore"> & {
  readonly sampleJson: string;
  readonly issueRows: number;
};

const decodeSamples = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({ id: Schema.String, stateType: Schema.Literals(sqlite.stateTypes) }),
    ),
  ),
);

function progressBatch(
  db: SqliteReader,
  organisationId: string,
  batch: readonly string[],
  visible: ReadableProjects | undefined,
) {
  return Effect.gen(function* () {
    const rows = yield* db.all<ProgressRow>(sql`
      with recursive ${trackerRanking(organisationId, batch, visible)}
      select root_id as "issueId",
        count(*) filter (where ${trackerProgressClassifications.total}) as total,
        count(*) filter (where ${trackerProgressClassifications.done}) as done,
        count(*) filter (where ${trackerProgressClassifications.canceled}) as canceled,
        count(*) filter (where ${trackerProgressClassifications.duplicate}) as duplicate,
        count(*) filter (where type = 'issue') as "issueRows",
        json_group_array(json_object('id', id, 'stateType', state_type) order by rank)
          filter (where type = 'issue' and rank <= ${maxProgressSamples}) as "sampleJson"
      from ranked group by root_id
    `);
    return rows.map(({ sampleJson, issueRows, ...row }): SnapshotProgress => ({
      ...row,
      sample: decodeSamples(sampleJson),
      hasMore: issueRows > maxProgressSamples,
    }));
  });
}

export function readSqliteIssueProgress(
  db: SqliteReader,
  organisationId: string,
  ids: readonly string[],
  visible: ReadableProjects | undefined,
) {
  return forBatches(ids, (batch) => progressBatch(db, organisationId, batch, visible));
}

/** The caller owns the transaction, so every read sees one snapshot. */
export function issueSnapshotSqlite(
  db: SqliteReader,
  member: Member,
  rows: readonly SnapshotRow[],
  detail?: SnapshotDetail,
  snapshotPolicy?: InitiativePolicy | null,
) {
  return Effect.gen(function* () {
    const organisationId = member.organisationId;
    const ids = snapshotIssueIds(rows);
    const policy =
      snapshotPolicy === undefined
        ? yield* sqliteInitiativeAuthorisation(db).scoped(member)
        : snapshotPolicy;
    const facts = yield* readSqliteIssueFacts(db, member, policy, rows, ids, detail);
    const members = yield* mentionPeopleSqlite(
      db,
      organisationId,
      snapshotPeopleIds(rows, facts.heads, detail, facts.workers),
    );
    const visible = policy ? readableProjectIdsSqlite(member, policy) : undefined;
    const progress = yield* readSqliteIssueProgress(db, organisationId, ids, visible);
    return assembleIssueSnapshot(facts, members, progress);
  });
}
