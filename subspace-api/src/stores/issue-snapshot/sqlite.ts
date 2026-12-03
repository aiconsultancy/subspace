import { and, asc, eq, exists, gt, inArray, isNull, notExists, or, sql } from "drizzle-orm";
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
  type SnapshotProgress,
  type SnapshotRow,
} from "./contract";
import { scopeWorkReferencesWith } from "../../work-references";
import { sqliteWorkReferenceStore } from "../work-references/sqlite";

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

function labelRows(db: SqliteReader, organisationId: string, batch: readonly string[]) {
  return db
    .select({ issueId: sqlite.issueLabels.issueId, label: sqlite.labels })
    .from(sqlite.issueLabels)
    .innerJoin(
      sqlite.labels,
      and(
        eq(sqlite.labels.organisationId, organisationId),
        eq(sqlite.labels.id, sqlite.issueLabels.labelId),
      ),
    )
    .where(
      and(
        eq(sqlite.issueLabels.organisationId, organisationId),
        inArray(sqlite.issueLabels.issueId, batch),
      ),
    )
    .orderBy(sql`${sqlite.labels.name} collate binary`, asc(sqlite.labels.id));
}

function commentRows(db: SqliteReader, organisationId: string, batch: readonly string[]) {
  return db
    .select({ issueId: sqlite.comments.issueId, count: sql<number>`count(*)` })
    .from(sqlite.comments)
    .where(
      and(
        eq(sqlite.comments.organisationId, organisationId),
        inArray(sqlite.comments.issueId, batch),
        isNull(sqlite.comments.deletedAt),
      ),
    )
    .groupBy(sqlite.comments.issueId);
}

function todoRows(db: SqliteReader, organisationId: string, batch: readonly string[]) {
  return db
    .select({
      issueId: sqlite.todos.issueId,
      total: sql<number>`count(*)`,
      done: sql<number>`count(${sqlite.todos.doneAt})`,
    })
    .from(sqlite.todos)
    .where(
      and(eq(sqlite.todos.organisationId, organisationId), inArray(sqlite.todos.issueId, batch)),
    )
    .groupBy(sqlite.todos.issueId);
}

/** The newest activity per issue, by creation time and then ID, as PostgreSQL's DISTINCT ON picks it. */
function headRows(db: SqliteReader, organisationId: string, batch: readonly string[]) {
  const later = alias(sqlite.issueActivity, "later");
  return db
    .select()
    .from(sqlite.issueActivity)
    .where(
      and(
        eq(sqlite.issueActivity.organisationId, organisationId),
        inArray(sqlite.issueActivity.issueId, batch),
        notExists(
          db
            .select({ id: later.id })
            .from(later)
            .where(
              and(
                eq(later.organisationId, sqlite.issueActivity.organisationId),
                eq(later.issueId, sqlite.issueActivity.issueId),
                or(
                  gt(later.createdAt, sqlite.issueActivity.createdAt),
                  and(
                    eq(later.createdAt, sqlite.issueActivity.createdAt),
                    gt(later.id, sqlite.issueActivity.id),
                  ),
                ),
              ),
            ),
        ),
      ),
    );
}

function blockedRows(
  db: SqliteReader,
  organisationId: string,
  batch: readonly string[],
  visible: ReadableProjects | undefined,
) {
  return db
    .selectDistinct({ id: sqlite.issueRelations.targetId })
    .from(sqlite.issueRelations)
    .innerJoin(
      sqlite.issues,
      and(
        eq(sqlite.issues.organisationId, organisationId),
        eq(sqlite.issues.id, sqlite.issueRelations.sourceId),
      ),
    )
    .innerJoin(
      sqlite.states,
      and(
        eq(sqlite.states.organisationId, organisationId),
        eq(sqlite.states.id, sqlite.issues.stateId),
        eq(sqlite.states.projectId, sqlite.issues.projectId),
      ),
    )
    .where(
      and(
        eq(sqlite.issueRelations.organisationId, organisationId),
        inArray(sqlite.issueRelations.targetId, batch),
        eq(sqlite.issueRelations.kind, "blocks"),
        visible ? inArray(sqlite.issues.projectId, visible) : undefined,
        isNull(sqlite.issues.archivedAt),
        sql`${sqlite.states.type} not in ('completed', 'canceled', 'duplicate')`,
      ),
    );
}

/** A scoped reader sees a pull request only through a repository of a project that holds the issue. */
function pullRows(
  db: SqliteReader,
  organisationId: string,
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
    .innerJoin(
      sqlite.pullRequests,
      and(
        eq(sqlite.pullRequests.organisationId, organisationId),
        eq(sqlite.pullRequests.id, sqlite.pullRequestLinks.pullRequestId),
      ),
    )
    .where(
      and(
        eq(sqlite.pullRequestLinks.organisationId, organisationId),
        inArray(sqlite.pullRequestLinks.issueId, batch),
        eq(sqlite.pullRequestLinks.active, true),
        scoped
          ? exists(
              db
                .select({ id: sqlite.projectRepositories.projectId })
                .from(sqlite.projectRepositories)
                .innerJoin(
                  sqlite.issues,
                  and(
                    eq(sqlite.issues.organisationId, organisationId),
                    eq(sqlite.issues.id, sqlite.pullRequestLinks.issueId),
                    eq(sqlite.issues.projectId, sqlite.projectRepositories.projectId),
                  ),
                )
                .where(
                  and(
                    eq(sqlite.projectRepositories.organisationId, organisationId),
                    eq(sqlite.projectRepositories.repository, sqlite.pullRequests.repository),
                  ),
                ),
            )
          : undefined,
      ),
    );
}

function readSqliteIssueFacts(
  db: SqliteReader,
  member: Member,
  policy: InitiativePolicy | null,
  rows: readonly SnapshotRow[],
  ids: readonly string[],
) {
  return Effect.gen(function* () {
    if (!ids.length) return emptySnapshotFacts;
    const organisationId = member.organisationId;
    const visible = policy ? readableProjectIdsSqlite(db, member, policy) : undefined;
    const parents = snapshotParentIds(rows);
    const visibleParents =
      visible && parents.length
        ? (yield* db
            .select({ id: sqlite.issues.id })
            .from(sqlite.issues)
            .where(
              and(
                eq(sqlite.issues.organisationId, organisationId),
                inArray(sqlite.issues.id, parents),
                inArray(sqlite.issues.projectId, visible),
              ),
            )).map(({ id }) => id)
        : parents;
    const heads = yield* forBatches(ids, (batch) => headRows(db, organisationId, batch));
    const projectByIssue = new Map(rows.map(({ issue }) => [issue.id, issue.projectId]));
    const safeActivity = yield* scopeWorkReferencesWith(
      sqliteWorkReferenceStore(db),
      member,
      policy,
      heads.map(({ data, issueId }) => ({ data, projectId: projectByIssue.get(issueId) ?? null })),
    );
    return {
      labels: yield* forBatches(ids, (batch) => labelRows(db, organisationId, batch)),
      comments: yield* forBatches(ids, (batch) => commentRows(db, organisationId, batch)),
      todos: yield* forBatches(ids, (batch) => todoRows(db, organisationId, batch)),
      heads: heads.map((event, index) => ({ ...event, data: safeActivity[index]! })),
      blocked: (yield* forBatches(ids, (batch) =>
        blockedRows(db, organisationId, batch, visible),
      )).map(({ id }) => id),
      pulls: yield* forBatches(ids, (batch) =>
        pullRows(db, organisationId, batch, policy !== null),
      ),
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
        count(*) filter (where type = 'issue' and state_type not in ('canceled', 'duplicate')) as total,
        count(*) filter (where type = 'issue' and state_type = 'completed') as done,
        count(*) filter (where type = 'issue' and state_type = 'canceled') as canceled,
        count(*) filter (where type = 'issue' and state_type = 'duplicate') as duplicate,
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

function readSqliteIssueProgress(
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
  detail?: SnapshotRow,
) {
  return Effect.gen(function* () {
    const organisationId = member.organisationId;
    const ids = snapshotIssueIds(rows);
    const policy = yield* sqliteInitiativeAuthorisation(db).scoped(member);
    const facts = yield* readSqliteIssueFacts(db, member, policy, rows, ids);
    const members = yield* mentionPeopleSqlite(
      db,
      organisationId,
      snapshotPeopleIds(rows, facts.heads, detail),
    );
    const visible = policy ? readableProjectIdsSqlite(db, member, policy) : undefined;
    const progress = yield* readSqliteIssueProgress(db, organisationId, ids, visible);
    return assembleIssueSnapshot(facts, members, progress);
  });
}
