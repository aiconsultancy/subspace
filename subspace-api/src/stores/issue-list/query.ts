import {
  and,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  notExists,
  or,
  sql,
  type AnyColumn,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { Effect } from "effect";
import { problem } from "../../problems";
import type { GroupQuery } from "../../issue-contract";
import type { IssueFilter } from "../../issue-filter";
import { today } from "../../validation";
import type { InitiativePolicy } from "../initiative-access/policy";
import { visibleProjectFilter } from "../initiative-access/query";
import { liveEvidenceForIssue } from "../issue-evidence/query";

type Tables =
  | "issues"
  | "projects"
  | "cycles"
  | "states"
  | "users"
  | "issueEvidence"
  | "issueLabels"
  | "issueSubscriptions";
type IssueQueryBindings = {
  tables: Pick<typeof postgres, Tables> | Pick<typeof sqlite, Tables>;
  stateName: SQLWrapper;
  search: (q: string) => (column: SQLWrapper) => SQL;
  searchColumns: readonly SQLWrapper[];
  nativeId: (id: string) => string;
};

// Matches canonical lower-case UUIDs so text-based filters preserve exact case-sensitive semantics
// while still binding natively to indexed UUID columns without `::text` casts on PostgreSQL.
const canonicalLowerUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const isCanonicalLowerUuid = (value: string) => canonicalLowerUuid.test(value);

type JoinTables =
  | Pick<typeof postgres, "issues" | "projects" | "states" | "cycles">
  | Pick<typeof sqlite, "issues" | "projects" | "states" | "cycles">;

export function issueJoins({ issues, projects, states, cycles }: JoinTables, org: string) {
  return {
    project: and(eq(projects.organisationId, org), eq(projects.id, issues.projectId)),
    state: and(
      eq(states.organisationId, org),
      eq(states.id, issues.stateId),
      eq(states.projectId, issues.projectId),
    ),
    cycle: and(
      eq(cycles.organisationId, org),
      eq(cycles.id, issues.cycleId),
      eq(cycles.projectId, issues.projectId),
    ),
  };
}

export const IssueCountLimit = 200;

export function boundedIssueCount(tables: JoinTables, org: string, where: SQL | undefined) {
  if (!where) throw new Error("Issue counts require a scoped predicate.");
  const { issues, projects, states, cycles } = tables;
  const joins = issueJoins(tables, org);
  return sql`select cast(count(*) as integer) as count from (
    select 1 from ${issues}
    inner join ${projects} on ${joins.project}
    inner join ${states} on ${joins.state}
    left join ${cycles} on ${joins.cycle}
    where ${where}
    limit ${IssueCountLimit + 1}
  ) as matches`;
}

/**
 * The cycles that a filter names by number or state. Their IDs are read first: the database then
 * plans the issue query for those cycles and can use the cycle index.
 */
export function namedCycles(
  {
    tables: { cycles },
    calendar,
  }: {
    tables: Pick<JoinTables, "cycles">;
    calendar: Record<"id" | "organisationId" | "projectId" | "state" | "number", AnyColumn>;
  },
  org: string,
  values: readonly string[] = [],
  projectId?: string,
) {
  const adjacent = (state: "upcoming" | "closed") =>
    and(
      eq(cycles.state, state),
      notExists(sql`(select ${calendar.id} from ${cycles} ${sql.identifier("calendar")}
        where ${and(
          eq(calendar.organisationId, cycles.organisationId),
          eq(calendar.projectId, cycles.projectId),
          eq(calendar.state, state),
          state === "upcoming"
            ? lt(calendar.number, cycles.number)
            : lt(cycles.number, calendar.number),
        )})`),
    );
  const numbers = projectId ? values.filter((value) => /^(?:0|-?[1-9][0-9]*)$/u.test(value)) : [];
  const named = or(
    numbers.length ? inArray(sql`cast(${cycles.number} as text)`, numbers) : undefined,
    values.includes("current") ? eq(cycles.state, "current") : undefined,
    values.includes("next") ? adjacent("upcoming") : undefined,
    values.includes("previous") ? adjacent("closed") : undefined,
  );
  return (
    named &&
    and(
      eq(cycles.organisationId, org),
      projectId ? eq(cycles.projectId, projectId) : undefined,
      named,
    )
  );
}

/** Shared predicates retain native columns so Drizzle encodes dates and booleans per engine. */
export function issueWhere(
  bindings: IssueQueryBindings,
  member: Member,
  policy: InitiativePolicy | null,
  filters: IssueFilter,
  cycleIds: readonly string[],
  projectId?: string,
  parent?: string,
) {
  const { tables, nativeId } = bindings;
  const { issues, projects, states, users, issueLabels, issueSubscriptions, issueEvidence } =
    tables;
  const org = member.organisationId;
  const self = nativeId(member.id);
  const personFilter = (column: AnyColumn, values?: readonly string[]) => {
    if (!values?.length) return;
    const ids = values
      .filter((value) => value !== "none")
      .map((value) => (value === "me" ? self : value))
      .filter(isCanonicalLowerUuid);
    return (
      or(
        ids.length ? inArray(column, ids) : undefined,
        values.includes("none") ? isNull(column) : undefined,
      ) ?? sql`false`
    );
  };
  const cycleFilter = (values: readonly string[]) => {
    const ids = [...values.filter(isCanonicalLowerUuid), ...cycleIds];
    return (
      or(
        ids.length ? inArray(issues.cycleId, ids) : undefined,
        values.includes("none") || values.includes("unplanned")
          ? isNull(issues.cycleId)
          : undefined,
      ) ?? sql`false`
    );
  };
  const dueFilter = () => {
    if (filters.due === "none") return isNull(issues.dueDate);
    if (filters.due === "overdue") return lt(issues.dueDate, today());
    if (filters.due === "thisWeek") {
      const monday = new Date(`${today()}T00:00:00.000Z`);
      monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
      const sunday = new Date(monday);
      sunday.setUTCDate(sunday.getUTCDate() + 6);
      return and(
        gte(issues.dueDate, monday.toISOString().slice(0, 10)),
        lte(issues.dueDate, sunday.toISOString().slice(0, 10)),
      );
    }
    return undefined;
  };
  const subscription = sql`(select ${issueSubscriptions.issueId} from ${issueSubscriptions}
    where ${and(
      eq(issueSubscriptions.organisationId, org),
      eq(issueSubscriptions.issueId, issues.id),
      eq(issueSubscriptions.userId, self),
      eq(issueSubscriptions.subscribed, true),
    )})`;
  const liveEvidence = liveEvidenceForIssue(issueEvidence, issues.organisationId, issues.id);
  const q = filters.q?.trim();
  return and(
    eq(issues.organisationId, org),
    visibleProjectFilter(policy, projects.id, projects.initiativeId),
    filters.includeArchived
      ? undefined
      : and(isNull(issues.archivedAt), isNull(projects.archivedAt)),
    projectId ? eq(issues.projectId, projectId) : undefined,
    filters.projectIds ? inArray(issues.projectId, filters.projectIds.map(nativeId)) : undefined,
    filters.milestone?.length
      ? (or(
          filters.milestone.some(isCanonicalLowerUuid)
            ? inArray(issues.milestoneId, filters.milestone.filter(isCanonicalLowerUuid))
            : undefined,
          filters.milestone.includes("none") ? isNull(issues.milestoneId) : undefined,
        ) ?? sql`false`)
      : undefined,
    filters.cycle?.length ? cycleFilter(filters.cycle) : undefined,
    filters.subscribed === undefined
      ? undefined
      : filters.subscribed
        ? exists(subscription)
        : notExists(subscription),
    filters.hasEvidence === undefined
      ? undefined
      : filters.hasEvidence
        ? exists(liveEvidence)
        : notExists(liveEvidence),
    filters.updatedSince
      ? gte(issues.updatedAt, new Date(filters.updatedSince.epochMilliseconds))
      : undefined,
    filters.activitySince
      ? gte(issues.lastActivityAt, new Date(filters.activitySince.epochMilliseconds))
      : undefined,
    filters.completedSince
      ? gte(issues.completedAt, new Date(filters.completedSince.epochMilliseconds))
      : undefined,
    filters.hasParent === undefined
      ? undefined
      : filters.hasParent
        ? isNotNull(issues.parentId)
        : isNull(issues.parentId),
    parent === "none"
      ? isNull(issues.parentId)
      : parent
        ? eq(issues.parentId, nativeId(parent))
        : undefined,
    filters.stateId ? eq(issues.stateId, nativeId(filters.stateId)) : undefined,
    filters.stateType?.length ? inArray(states.type, filters.stateType) : undefined,
    filters.state?.length
      ? or(
          filters.state.some(isCanonicalLowerUuid)
            ? inArray(states.id, filters.state.filter(isCanonicalLowerUuid))
            : undefined,
          inArray(
            bindings.stateName,
            filters.state.map((name) => name.toLowerCase()),
          ),
        )
      : undefined,
    filters.priority?.length ? inArray(issues.priority, filters.priority) : undefined,
    or(
      personFilter(issues.assigneeId, filters.assignee),
      filters.includeOwned ? eq(issues.ownerId, self) : undefined,
    ),
    filters.readyForAgents === undefined
      ? undefined
      : eq(issues.readyForAgents, filters.readyForAgents),
    filters.assigneeKind
      ? exists(sql`(select ${users.id} from ${users}
      where ${and(
        eq(users.organisationId, org),
        eq(users.id, issues.assigneeId),
        filters.assigneeKind === "agent" ? isNotNull(users.agentRank) : isNull(users.agentRank),
      )})`)
      : undefined,
    personFilter(issues.ownerId, filters.owner),
    personFilter(issues.createdById, filters.creator),
    filters.type ? eq(issues.type, filters.type) : undefined,
    filters.label?.length
      ? exists(sql`(select ${issueLabels.issueId} from ${issueLabels}
      where ${and(
        eq(issueLabels.organisationId, org),
        eq(issueLabels.issueId, issues.id),
        inArray(issueLabels.labelId, filters.label.map(nativeId)),
      )})`)
      : undefined,
    q ? or(...bindings.searchColumns.map(bindings.search(q))) : undefined,
    dueFilter(),
  );
}

// Grouped parent selection offers active root trackers. Keep the effective
// filters in the cursor so the list endpoint can continue the same search.
export function groupFilters({
  groupBy,
  limitPerGroup: _limit,
  parentFor,
  ...filters
}: typeof GroupQuery.Type) {
  if (groupBy === "state" && !filters.project)
    return Effect.fail(problem(400, "State groups require a project."));
  if (parentFor) {
    if (
      (filters.type && filters.type !== "tracker") ||
      (filters.parent && filters.parent !== "none")
    )
      return Effect.fail(problem(400, "Grouped parent candidates require top-level trackers."));
    return Effect.succeed({ ...filters, type: "tracker" as const, parent: "none" });
  }
  return Effect.succeed(filters);
}

export type ProgressRow = { key: string; done: number; total: number };

/** Start at visible projects so zero counts and inaccessible projects stay distinct. */
export function projectProgressQuery(
  { projects, issues, states }: JoinTables,
  member: Member,
  policy: InitiativePolicy | null,
  keys: readonly string[],
) {
  const org = member.organisationId;
  const scope = and(
    eq(projects.organisationId, org),
    inArray(projects.key, [...keys]),
    visibleProjectFilter(policy, projects.id, projects.initiativeId),
  );
  return sql`select ${projects.key} as "key",
   cast(count(case when ${states.type} = 'completed' then 1 end) as integer) as done,
   cast(count(${states.id}) as integer) as total
 from ${projects}
 left join ${issues} on ${issues.organisationId} = ${org} and ${issues.projectId} = ${projects.id}
   and ${issues.archivedAt} is null and ${projects.archivedAt} is null
 left join ${states} on ${states.organisationId} = ${org} and ${states.projectId} = ${projects.id}
   and ${states.id} = ${issues.stateId} and ${states.type} not in ('canceled','duplicate')
 where ${scope}
 group by ${projects.key} order by ${projects.key}`;
}
