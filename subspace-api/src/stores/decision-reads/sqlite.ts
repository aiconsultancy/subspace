import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import { type SqliteDatabase, sqliteReadSnapshot } from "../../db/sqlite";
import {
  decisionIssues,
  decisionRevisions,
  decisions,
  issues,
  projects,
  users,
} from "../../db/sqlite-schema";
import { cursorTimeFromDate, encodeCursor, readCursor } from "../../paging";
import * as schema from "../../db/sqlite-schema";
import { decisionQueries } from "./queries";
import { decisionMissingWith } from "../decision-access/policy";
import { decisionApprovalReadsSqlite } from "../decision-access/sqlite";
import type { InitiativePolicy } from "../initiative-access/policy";
import {
  readableProjectIdsSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import { visibleProjectFilter } from "../initiative-access/query";
import {
  type DecisionAccess,
  type DecisionFilterPlan,
  type DecisionFilters,
  type DecisionIssueLink,
  type DecisionJoin,
  type DecisionListQuery,
  type DecisionScope,
  type DecisionSummaryRow,
  decisionAccessWith,
  decisionCounts,
  decisionDto,
  decisionFilterPlan,
  decisionMember,
  decisionNotFound,
  decisionViewWith,
  groupDecisionLinks,
  pageRevisions,
  relatedDecisionIds,
  requireNotWaiting,
  revisionDetailWith,
  revisionHistory,
  type SearchPlan,
} from "./contract";

type Reader = Pick<SqliteDatabase, "all" | "select">;

const maker = alias(users, "decision_maker");
const projectJoin = (organisationId: string) => decisionQueries(schema, organisationId).projectJoin;
const actorJoin = (organisationId: string) => decisionQueries(schema, organisationId).actorJoin;

function joinedDecisionsSqlite(db: Reader, organisationId: string) {
  return db
    .select({
      decision: decisions,
      project: projects,
      actor: users,
      maker,
    })
    .from(decisions)
    .innerJoin(projects, projectJoin(organisationId))
    .innerJoin(users, actorJoin(organisationId))
    .leftJoin(
      maker,
      and(eq(maker.organisationId, organisationId), eq(maker.id, decisions.madeByUserId)),
    );
}

// The cursor position is the decision's creation time in milliseconds, which is all SQLite stores.
function withCursorTimes<T extends { readonly decision: { readonly createdAt: Date } }>(
  rows: readonly T[],
) {
  return rows.map((row) => ({ ...row, cursorTime: cursorTimeFromDate(row.decision.createdAt) }));
}

export function linkedIssuesSqlite(
  db: Reader,
  member: DecisionScope,
  ids: readonly string[],
  policy: InitiativePolicy | null = null,
) {
  if (!ids.length) return Effect.succeed(new Map<string, DecisionIssueLink[]>());
  return Effect.gen(function* () {
    const query = decisionQueries(schema, member.organisationId);
    // The pinned PostgreSQL image orders identifiers bytewise.
    const rows = yield* db
      .select(query.links)
      .from(decisionIssues)
      .innerJoin(issues, query.issueJoin)
      .where(
        query.linkedIssues(
          ids,
          policy ? inArray(issues.projectId, readableProjectIdsSqlite(member, policy)) : undefined,
        ),
      )
      .orderBy(sql`${issues.identifier} collate binary`, asc(issues.id));
    return groupDecisionLinks(rows);
  });
}

function relatedSummariesSqlite(
  db: Reader,
  member: DecisionScope,
  rows: readonly DecisionJoin[],
  policy: InitiativePolicy | null,
) {
  const ids = relatedDecisionIds(rows);
  return ids.length
    ? Effect.map(
        db
          .select(decisionQueries(schema, member.organisationId).summary)
          .from(decisions)
          .where(
            and(
              eq(decisions.organisationId, member.organisationId),
              inArray(decisions.id, ids),
              policy
                ? inArray(decisions.projectId, readableProjectIdsSqlite(member, policy))
                : undefined,
            ),
          ),
        (found) => new Map(found.map((row) => [row.id, row])),
      )
    : Effect.succeed(new Map<string, DecisionSummaryRow>());
}

// `instr` matches literally, so `%` and `_` in a query are ordinary characters. The keys hold the
// PostgreSQL lowercase mapping, and the needle is lowercased in JavaScript as PostgreSQL receives it.
function searchConditionSqlite(search: SearchPlan) {
  switch (search.kind) {
    case "identifier":
      return eq(decisions.identifier, search.identifier);
    case "prefix":
      return sql`instr(${decisions.identifier}, ${search.prefix}) = 1`;
    case "text":
      return or(
        ...[
          decisions.titleKey,
          decisions.decisionKey,
          decisions.contextKey,
          decisions.whyKey,
          decisions.implicationsKey,
          decisions.alternativesKey,
        ].map((column) => sql`instr(${column}, ${search.needle}) > 0`),
      );
  }
}

function decisionConditionsSqlite(
  member: DecisionScope,
  plan: DecisionFilterPlan,
  policy: InitiativePolicy | null,
) {
  const { tag, search } = plan;
  return and(
    decisionQueries(schema, member.organisationId).filter(
      plan,
      visibleProjectFilter(policy, projects.initiativeId),
      policy ? inArray(issues.projectId, readableProjectIdsSqlite(member, policy)) : undefined,
    ),
    tag !== undefined
      ? sql`exists (select 1 from json_each(${decisions.tags}) as element where element.value = ${tag})`
      : undefined,
    search ? searchConditionSqlite(search) : undefined,
  );
}

function loadAccessSqlite(db: Reader, member: DecisionScope) {
  return decisionAccessWith(
    member,
    sqliteInitiativeAuthorisation(db),
    decisionApprovalReadsSqlite(db, member),
  );
}

export function rowDataSqlite(
  db: Reader,
  member: DecisionScope,
  reference: string,
  project?: string,
  policy: InitiativePolicy | null = null,
) {
  return joinedDecisionsSqlite(db, member.organisationId).where(
    decisionQueries(schema, member.organisationId).reference(
      reference,
      project,
      visibleProjectFilter(policy, projects.initiativeId),
    ),
  );
}

function decisionProjectionSqlite(
  db: Reader,
  member: DecisionScope,
  reference: string,
  policy: InitiativePolicy | null,
) {
  return Effect.gen(function* () {
    const found = yield* rowDataSqlite(db, member, reference, undefined, policy);
    const [row] = withCursorTimes(found);
    if (!row) return;
    const { id } = row.decision;
    const links = yield* linkedIssuesSqlite(db, member, [id], policy);
    const related = yield* relatedSummariesSqlite(db, member, [row], policy);
    return { row, links: links.get(id) ?? [], related };
  });
}

function currentDecisionSqlite(
  db: Reader,
  member: DecisionScope,
  access: DecisionAccess,
  reference: string,
) {
  return Effect.gen(function* () {
    const data = yield* decisionProjectionSqlite(db, member, reference, access.policy);
    if (!data) return yield* decisionMissingWith(access.authorisation, member, decisionNotFound);
    return yield* decisionViewWith(access, data.row, data.links, data.related);
  });
}

/** For revision writes only. Redaction belongs to the reader of the saved revision. */
export function decisionSnapshotSqlite(db: Reader, member: DecisionScope, id: string) {
  return Effect.gen(function* () {
    const data = yield* decisionProjectionSqlite(db, member, id, null);
    if (!data)
      return yield* decisionMissingWith(
        sqliteInitiativeAuthorisation(db),
        member,
        decisionNotFound,
      );
    const assignee = data.row.decision.assigneeId
      ? yield* decisionApprovalReadsSqlite(db, member).member(data.row.decision.assigneeId)
      : undefined;
    return decisionDto(
      data.row,
      data.links,
      data.related,
      false,
      true,
      null,
      assignee ? decisionMember(assignee) : null,
    );
  });
}

export function getDecisionSqlite(db: Reader, member: DecisionScope, reference: string) {
  return Effect.flatMap(loadAccessSqlite(db, member), (access) =>
    currentDecisionSqlite(db, member, access, reference),
  );
}

export function listDecisionsSqlite(
  db: SqliteDatabase,
  member: DecisionScope,
  query: DecisionListQuery,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      Effect.gen(function* () {
        const organisationId = member.organisationId;
        const { limit = 50, cursor, status, ...filters } = query;
        const anchor = yield* readCursor(cursor);
        const access = yield* loadAccessSqlite(tx, member);
        const plan = yield* decisionFilterPlan(filters);
        yield* requireNotWaiting(access.policy);
        const found = yield* joinedDecisionsSqlite(tx, organisationId)
          .where(
            and(
              decisionConditionsSqlite(member, plan, access.policy),
              status?.length ? inArray(decisions.status, [...status]) : undefined,
              anchor
                ? sql`(${decisions.createdAt}, ${decisions.id}) < (${anchor.timeMs}, ${anchor.id.toLowerCase()})`
                : undefined,
            ),
          )
          .orderBy(desc(decisions.createdAt), desc(decisions.id))
          .limit(limit + 1);
        const rows = withCursorTimes(found);
        const items = rows.slice(0, limit);
        const links = yield* linkedIssuesSqlite(
          tx,
          member,
          items.map(({ decision }) => decision.id),
          access.policy,
        );
        const related = yield* relatedSummariesSqlite(tx, member, items, access.policy);
        const last = items.at(-1);
        return {
          items: yield* Effect.forEach(items, (row) =>
            decisionViewWith(access, row, links.get(row.decision.id) ?? [], related),
          ),
          nextCursor:
            last && rows.length > limit ? encodeCursor(last.cursorTime, last.decision.id) : null,
        };
      }),
    ),
  );
}

export function countDecisionsSqlite(
  db: SqliteDatabase,
  member: DecisionScope,
  query: DecisionFilters,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      Effect.gen(function* () {
        const organisationId = member.organisationId;
        const access = yield* loadAccessSqlite(tx, member);
        const plan = yield* decisionFilterPlan(query);
        yield* requireNotWaiting(access.policy);
        const rows = yield* tx
          .select({ status: decisions.status, count: sql<number>`count(*)` })
          .from(decisions)
          .innerJoin(projects, projectJoin(organisationId))
          .innerJoin(users, actorJoin(organisationId))
          .where(decisionConditionsSqlite(member, plan, access.policy))
          .groupBy(decisions.status);
        return decisionCounts(rows);
      }),
    ),
  );
}

function revisionsSqlite(
  db: Reader,
  member: DecisionScope,
  access: DecisionAccess,
  reference: string,
) {
  return Effect.gen(function* () {
    const current = yield* currentDecisionSqlite(db, member, access, reference);
    const rows = yield* db
      .select()
      .from(decisionRevisions)
      .where(decisionQueries(schema, member.organisationId).revisions(current.id))
      .orderBy(decisionRevisions.number);
    return { current, rows: revisionHistory(current, rows) };
  });
}

export function listRevisionsSqlite(
  db: SqliteDatabase,
  member: DecisionScope,
  id: string,
  query: { readonly limit?: number; readonly cursor?: string },
) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      Effect.gen(function* () {
        const access = yield* loadAccessSqlite(tx, member);
        const { current, rows } = yield* revisionsSqlite(tx, member, access, id);
        return yield* pageRevisions(member, current, rows, query);
      }),
    ),
  );
}

function visibleIssueIdsSqlite(
  db: Reader,
  member: DecisionScope,
  policy: InitiativePolicy | null,
  ids: readonly string[],
) {
  if (!ids.length) return Effect.succeed(new Set<string>());
  return db
    .select({ id: issues.id })
    .from(issues)
    .where(
      decisionQueries(schema, member.organisationId).visibleIssueIds(
        ids,
        policy ? inArray(issues.projectId, readableProjectIdsSqlite(member, policy)) : undefined,
      ),
    )
    .pipe(Effect.map((rows) => new Set(rows.map(({ id }) => id))));
}

export function getRevisionSqlite(
  db: SqliteDatabase,
  member: DecisionScope,
  id: string,
  revisionId: string,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      Effect.gen(function* () {
        const access = yield* loadAccessSqlite(tx, member);
        const { current, rows } = yield* revisionsSqlite(tx, member, access, id);
        return yield* revisionDetailWith(access, current, rows, revisionId, (ids) =>
          visibleIssueIdsSqlite(tx, member, access.policy, ids),
        );
      }),
    ),
  );
}
