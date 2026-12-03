import { and, desc, eq, exists, inArray, or, sql } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { alias } from "drizzle-orm/pg-core";
import { Effect } from "effect";
import type { Database } from "../../db";
import { readableProjectIds, visibleProjectFilter } from "../../initiative-policy";
import { cursorTime, encodeCursor, readCursor } from "../../paging";
import {
  decisionIssues,
  decisionRevisions,
  decisions,
  issues,
  projects,
  users,
} from "../../schema";
import { isUuid } from "../../validation";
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

type Db = (typeof Database)["Service"];
type Reader = Db;

const orgScope = (member: DecisionScope) => eq(decisions.organisationId, member.organisationId);
const projectJoin = (member: DecisionScope) =>
  and(eq(projects.organisationId, member.organisationId), eq(projects.id, decisions.projectId));
const actorJoin = (member: DecisionScope) =>
  and(eq(users.organisationId, member.organisationId), eq(users.id, decisions.recordedById));

const maker = alias(users, "decision_maker");
const decisionSummary = {
  id: decisions.id,
  identifier: decisions.identifier,
  title: decisions.title,
  status: decisions.status,
};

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
  reference: string,
  project?: string,
  policy: InitiativePolicy | null = null,
) {
  return joinedDecisions(db, member).where(
    and(
      orgScope(member),
      visibleProjectFilter(policy, projects.initiativeId),
      isUuid(reference)
        ? eq(decisions.id, reference)
        : eq(decisions.identifier, reference.toUpperCase()),
      project ? eq(decisions.projectId, project) : undefined,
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
    const org = member.organisationId;
    const rows = yield* db
      .select({
        decisionId: decisionIssues.decisionId,
        id: issues.id,
        identifier: issues.identifier,
        title: issues.title,
      })
      .from(decisionIssues)
      .innerJoin(issues, and(eq(issues.organisationId, org), eq(issues.id, decisionIssues.issueId)))
      .where(
        and(
          eq(decisionIssues.organisationId, org),
          inArray(decisionIssues.decisionId, [...ids]),
          policy ? inArray(issues.projectId, readableProjectIds(db, member, policy)) : undefined,
        ),
      )
      .orderBy(issues.identifier, issues.id);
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
        db
          .select(decisionSummary)
          .from(decisions)
          .where(
            and(
              orgScope(member),
              inArray(decisions.id, ids),
              policy
                ? inArray(decisions.projectId, readableProjectIds(db, member, policy))
                : undefined,
            ),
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
        ].map((column) => sql`strpos(lower(${column}), ${search.needle}) > 0`),
      );
  }
}

function decisionConditions(
  db: Reader,
  member: DecisionScope,
  plan: DecisionFilterPlan,
  policy: InitiativePolicy | null,
) {
  const { project, issue, madeByType, tag, search } = plan;
  return and(
    orgScope(member),
    visibleProjectFilter(policy, projects.initiativeId),
    project
      ? "id" in project
        ? eq(decisions.projectId, project.id)
        : eq(projects.key, project.key)
      : undefined,
    madeByType ? eq(decisions.madeByType, madeByType) : undefined,
    tag !== undefined ? sql`${decisions.tags} @> ${JSON.stringify([tag])}::jsonb` : undefined,
    issue
      ? exists(
          db
            .select({ id: decisionIssues.issueId })
            .from(decisionIssues)
            .innerJoin(
              issues,
              and(
                eq(issues.organisationId, member.organisationId),
                eq(issues.id, decisionIssues.issueId),
              ),
            )
            .where(
              and(
                eq(decisionIssues.organisationId, member.organisationId),
                eq(decisionIssues.decisionId, decisions.id),
                policy
                  ? inArray(issues.projectId, readableProjectIds(db, member, policy))
                  : undefined,
                "id" in issue ? eq(issues.id, issue.id) : eq(issues.identifier, issue.identifier),
              ),
            ),
        )
      : undefined,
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

function currentDecision(
  db: Reader,
  member: DecisionScope,
  access: DecisionAccess,
  reference: string,
) {
  return Effect.gen(function* () {
    const data = yield* decisionProjection(db, member, reference, access.policy);
    if (!data) return yield* decisionMissingWith(access.authorisation, member, decisionNotFound);
    return yield* decisionViewWith(access, data.row, data.links, data.related);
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
    return decisionDto(data.row, data.links, data.related, false);
  });
}

export function getDecisionPostgres(db: Reader, member: DecisionScope, reference: string) {
  return Effect.flatMap(loadAccess(db, member), (access) =>
    currentDecision(db, member, access, reference),
  );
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
              decisionConditions(tx, member, plan, access.policy),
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
          .where(decisionConditions(tx, member, plan, access.policy))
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
    const current = yield* currentDecision(db, member, access, reference);
    const rows = yield* db
      .select()
      .from(decisionRevisions)
      .where(
        and(
          eq(decisionRevisions.organisationId, member.organisationId),
          eq(decisionRevisions.decisionId, current.id),
        ),
      )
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
    const { current, rows } = yield* revisionsPostgres(db, member, access, id);
    return yield* pageRevisions(member, current, rows, query);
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
    .select({ id: issues.id })
    .from(issues)
    .where(
      and(
        eq(issues.organisationId, member.organisationId),
        inArray(issues.id, [...ids]),
        policy ? inArray(issues.projectId, readableProjectIds(db, member, policy)) : undefined,
      ),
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
