import { type AnswerHistoryRow, decisionDetailWith } from "./answer-history";
import { and, desc, eq, inArray, lt, or, sql } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { alias } from "drizzle-orm/pg-core";
import { Effect } from "effect";
import { postgresLiteralSearch } from "../../db/literal-search";
import type { Database } from "../../db";
import { readableProjectIds, visibleProjectFilter } from "../../initiative-policy";
import { cursorTime, encodeCursor, readCursor } from "../../paging";
import { decisionRevisions, decisions, issues, projects, users } from "../../schema";
import * as schema from "../../schema";
import { decisionQueries } from "./queries";
import { decisionMissingWith } from "../decision-access/policy";
import { decisionApprovalReadsPostgres } from "../decision-access/postgres";
import type { InitiativePolicy } from "../initiative-access/policy";
import { postgresInitiativeAuthorisation } from "../initiative-access/postgres";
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
  preloadDecisionListReads,
  readRevisionCursor,
  relatedDecisionIds,
  requireNotWaiting,
  revisionDetailWith,
  revisionHistory,
  revisionPage,
  syntheticRevision,
  type SearchPlan,
} from "./contract";

type Db = (typeof Database)["Service"];
type Reader = Db;

const queries = (member: DecisionScope) => decisionQueries(schema, member.organisationId);
const projectJoin = (member: DecisionScope) => queries(member).projectJoin;
const actorJoin = (member: DecisionScope) => queries(member).actorJoin;

const maker = alias(users, "decision_maker");

function joinedDecisions(db: Reader, member: DecisionScope) {
  return db
    .select({
      decision: decisions,
      project: projects,
      actor: users,
      maker,
      cursorTime: cursorTime(decisions.createdAt),
    })
    .from(decisions)
    .innerJoin(projects, projectJoin(member))
    .innerJoin(users, actorJoin(member))
    .leftJoin(
      maker,
      and(eq(maker.organisationId, member.organisationId), eq(maker.id, decisions.madeByUserId)),
    );
}

/** The joined decision for a reference, limited to the policy's projects. Writes pass a policy to read as one. */
export function rowData(
  db: Reader,
  member: DecisionScope,
  reference: string | string[],
  project?: string,
  policy: InitiativePolicy | null = null,
) {
  return joinedDecisions(db, member).where(
    queries(member).reference(
      reference,
      project,
      visibleProjectFilter(policy, projects.id, projects.initiativeId),
    ),
  );
}

export function linkedIssues(
  db: Reader,
  member: DecisionScope,
  ids: readonly string[],
  policy: InitiativePolicy | null = null,
) {
  if (!ids.length) return Effect.succeed(new Map<string, DecisionIssueLink[]>());
  return Effect.gen(function* () {
    const rows = yield* db.execute<DecisionIssueLink & { decisionId: string }>(
      queries(member).linkedIssues(
        ids,
        policy ? inArray(issues.projectId, readableProjectIds(member, policy)) : undefined,
        sql`${issues.identifier}`,
      ),
      "objects",
    );
    return groupDecisionLinks(rows);
  });
}

function relatedSummaries(
  db: Reader,
  member: DecisionScope,
  rows: readonly DecisionJoin[],
  policy: InitiativePolicy | null,
) {
  const ids = relatedDecisionIds(rows);
  return ids.length
    ? Effect.map(
        db.execute<DecisionSummaryRow>(
          queries(member).relatedSummaries(
            ids,
            policy ? inArray(decisions.projectId, readableProjectIds(member, policy)) : undefined,
          ),
          "objects",
        ),
        (found) => new Map(found.map((row) => [row.id, row])),
      )
    : Effect.succeed(new Map<string, DecisionSummaryRow>());
}

function searchCondition(search: SearchPlan) {
  switch (search.kind) {
    case "identifier":
      return eq(decisions.identifier, search.identifier);
    case "prefix":
      return sql`starts_with(${decisions.identifier}, ${search.prefix})`;
    case "text":
      return or(
        ...[
          decisions.title,
          decisions.decision,
          decisions.context,
          decisions.why,
          decisions.implications,
          decisions.alternatives,
        ].map(postgresLiteralSearch(search.needle)),
      );
  }
}

function decisionConditions(
  member: DecisionScope,
  plan: DecisionFilterPlan,
  policy: InitiativePolicy | null,
) {
  const { tag, search } = plan;
  return and(
    queries(member).filter(
      plan,
      visibleProjectFilter(policy, projects.id, projects.initiativeId),
      policy ? inArray(issues.projectId, readableProjectIds(member, policy)) : undefined,
    ),
    tag !== undefined ? sql`${decisions.tags} @> ${JSON.stringify([tag])}::jsonb` : undefined,
    search ? searchCondition(search) : undefined,
  );
}

function loadAccess(db: Reader, member: DecisionScope) {
  return decisionAccessWith(
    member,
    postgresInitiativeAuthorisation(db),
    decisionApprovalReadsPostgres(db, member),
  );
}

function decisionProjection(
  db: Reader,
  member: DecisionScope,
  reference: string,
  policy: InitiativePolicy | null,
) {
  return Effect.gen(function* () {
    const [row] = yield* rowData(db, member, reference, undefined, policy);
    if (!row) return;
    const { id } = row.decision;
    const links = yield* linkedIssues(db, member, [id], policy);
    const related = yield* relatedSummaries(db, member, [row], policy);
    return { row, links: links.get(id) ?? [], related };
  });
}

function currentDecisionProjection(
  db: Reader,
  member: DecisionScope,
  access: DecisionAccess,
  reference: string,
) {
  return Effect.gen(function* () {
    const data = yield* decisionProjection(db, member, reference, access.policy);
    if (!data) return yield* decisionMissingWith(access.authorisation, member, decisionNotFound);
    return data;
  });
}

/** For revision writes only. Redaction belongs to the reader of the saved revision. */
export function decisionSnapshotPostgres(db: Reader, member: DecisionScope, id: string) {
  return Effect.gen(function* () {
    const data = yield* decisionProjection(db, member, id, null);
    if (!data)
      return yield* decisionMissingWith(
        postgresInitiativeAuthorisation(db),
        member,
        decisionNotFound,
      );
    const assignee = data.row.decision.assigneeId
      ? yield* decisionApprovalReadsPostgres(db, member).member(data.row.decision.assigneeId)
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

export function getDecisionPostgres(db: Reader, member: DecisionScope, reference: string) {
  return Effect.gen(function* () {
    const access = yield* loadAccess(db, member);
    const data = yield* currentDecisionProjection(db, member, access, reference);
    return yield* decisionDetailWith(
      (statement) => db.execute<AnswerHistoryRow>(statement).pipe(Effect.map(({ rows }) => rows)),
      access,
      data,
    );
  });
}

export function listDecisionsPostgres(db: Db, member: DecisionScope, query: DecisionListQuery) {
  return db.transaction(
    (tx) =>
      Effect.gen(function* () {
        const { limit = 50, cursor, status, ...filters } = query;
        const anchor = yield* readCursor(cursor);
        const access = yield* loadAccess(tx, member);
        const plan = yield* decisionFilterPlan(filters);
        yield* requireNotWaiting(access.policy);
        const rows = yield* joinedDecisions(tx, member)
          .where(
            and(
              decisionConditions(member, plan, access.policy),
              status?.length ? inArray(decisions.status, [...status]) : undefined,
              anchor
                ? sql`(${decisions.createdAt}, ${decisions.id}) < (${anchor.time}::timestamptz, ${anchor.id}::uuid)`
                : undefined,
            ),
          )
          .orderBy(desc(decisions.createdAt), desc(decisions.id))
          .limit(limit + 1);
        const items = rows.slice(0, limit);
        const links = yield* linkedIssues(
          tx,
          member,
          items.map(({ decision }) => decision.id),
          access.policy,
        );
        const related = yield* relatedSummaries(tx, member, items, access.policy);
        yield* preloadDecisionListReads(
          access.reads as ReturnType<typeof decisionApprovalReadsPostgres>,
          items,
        );
        const last = items.at(-1);
        return {
          items: yield* Effect.forEach(items, (row) =>
            decisionViewWith(access, row, links.get(row.decision.id) ?? [], related),
          ),
          nextCursor:
            last && rows.length > limit ? encodeCursor(last.cursorTime, last.decision.id) : null,
        };
      }),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export function countDecisionsPostgres(db: Db, member: DecisionScope, query: DecisionFilters) {
  return db.transaction(
    (tx) =>
      Effect.gen(function* () {
        const access = yield* loadAccess(tx, member);
        const plan = yield* decisionFilterPlan(query);
        yield* requireNotWaiting(access.policy);
        const rows = yield* tx
          .select({ status: decisions.status, count: sql<number>`count(*)::int` })
          .from(decisions)
          .innerJoin(projects, projectJoin(member))
          .innerJoin(users, actorJoin(member))
          .where(decisionConditions(member, plan, access.policy))
          .groupBy(decisions.status);
        return decisionCounts(rows);
      }),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

function revisionsPostgres(
  db: Reader,
  member: DecisionScope,
  access: DecisionAccess,
  reference: string,
) {
  return Effect.gen(function* () {
    const { row, links, related } = yield* currentDecisionProjection(db, member, access, reference);
    const current = yield* decisionViewWith(access, row, links, related);
    const rows = yield* db
      .select()
      .from(decisionRevisions)
      .where(queries(member).revisions(current.id))
      .orderBy(decisionRevisions.number);
    return { current, rows: revisionHistory(current, rows) };
  });
}

export function listRevisionsPostgres(
  db: Reader,
  member: DecisionScope,
  id: string,
  query: { readonly limit?: number; readonly cursor?: string },
) {
  return Effect.gen(function* () {
    const access = yield* loadAccess(db, member);
    const { row, links, related } = yield* currentDecisionProjection(db, member, access, id);
    const current = yield* decisionViewWith(access, row, links, related);
    const afterNumber = yield* readRevisionCursor(member, current.id, query.cursor);
    const limit = query.limit ?? 50;
    const baseWhere = queries(member).revisions(current.id);
    const rows = yield* db
      .select({
        id: decisionRevisions.id,
        number: decisionRevisions.number,
        savedAt: decisionRevisions.savedAt,
        changedFields: decisionRevisions.changedFields,
        savedBy: decisionRevisions.savedBy,
      })
      .from(decisionRevisions)
      .where(
        afterNumber === undefined
          ? baseWhere
          : and(baseWhere, lt(decisionRevisions.number, afterNumber)),
      )
      .orderBy(desc(decisionRevisions.number))
      .limit(limit + 1);
    if (rows.length > 0) return revisionPage(member, current.id, rows, limit);
    if (afterNumber === undefined || current.revisionNumber < afterNumber) {
      const [anySaved] = yield* db
        .select({ id: decisionRevisions.id })
        .from(decisionRevisions)
        .where(baseWhere)
        .limit(1);
      if (!anySaved) return revisionPage(member, current.id, [syntheticRevision(current)], limit);
    }
    return revisionPage(member, current.id, [], limit);
  });
}

function visibleIssueIdsPostgres(
  db: Reader,
  member: DecisionScope,
  policy: InitiativePolicy | null,
  ids: readonly string[],
): Effect.Effect<ReadonlySet<string>, EffectDrizzleQueryError> {
  if (!ids.length) return Effect.succeed(new Set<string>());
  return db
    .execute<{ id: string }>(
      queries(member).visibleIssueIds(
        ids,
        policy ? inArray(issues.projectId, readableProjectIds(member, policy)) : undefined,
      ),
      "objects",
    )
    .pipe(Effect.map((rows) => new Set(rows.map(({ id }) => id))));
}

export function getRevisionPostgres(
  db: Reader,
  member: DecisionScope,
  id: string,
  revisionId: string,
) {
  return Effect.gen(function* () {
    const access = yield* loadAccess(db, member);
    const { current, rows } = yield* revisionsPostgres(db, member, access, id);
    return yield* revisionDetailWith(access, current, rows, revisionId, (ids) =>
      visibleIssueIdsPostgres(db, member, access.policy, ids),
    );
  });
}
