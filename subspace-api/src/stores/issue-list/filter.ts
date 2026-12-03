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
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type { IssueFilter } from "../../issue-filter";
import { waitingForInitiative } from "../../initiative-policy";
import { readProjectSqlite } from "../../projects";
import { today } from "../../validation";
import {
  sqliteInitiativeAuthorisation,
  visibleProjectFilterSqlite,
} from "../initiative-access/sqlite";

type Reader = Pick<SqliteDatabase, "select">;
type PersonColumn =
  | typeof sqlite.issues.assigneeId
  | typeof sqlite.issues.ownerId
  | typeof sqlite.issues.createdById;

// PostgreSQL compares UUID columns as text where a filter casts them, and as UUIDs otherwise. Stored
// UUIDs are lower case, so only the UUID comparisons fold the requested ID.
const canonical = (ids: readonly string[]) => ids.map((id) => id.toLowerCase());

function personFilter(column: PersonColumn, actor: string, values?: readonly string[]) {
  if (!values?.length) return;
  const ids = values
    .filter((value) => value !== "none")
    .map((value) => (value === "me" ? actor : value));
  return or(
    ids.length ? inArray(column, ids) : undefined,
    values.includes("none") ? isNull(column) : undefined,
  );
}

function cycleFilter(db: Reader, values: readonly string[], inProject: boolean) {
  const calendar = alias(sqlite.cycles, "calendar");
  const adjacent = (state: "upcoming" | "closed") =>
    and(
      eq(sqlite.cycles.state, state),
      notExists(
        db
          .select({ id: calendar.id })
          .from(calendar)
          .where(
            and(
              eq(calendar.organisationId, sqlite.cycles.organisationId),
              eq(calendar.projectId, sqlite.cycles.projectId),
              eq(calendar.state, state),
              state === "upcoming"
                ? lt(calendar.number, sqlite.cycles.number)
                : lt(sqlite.cycles.number, calendar.number),
            ),
          ),
      ),
    );
  return or(
    inArray(sqlite.cycles.id, values),
    inProject ? inArray(sql`cast(${sqlite.cycles.number} as text)`, values) : undefined,
    values.includes("none") || values.includes("unplanned") ? isNull(sqlite.cycles.id) : undefined,
    values.includes("current") ? eq(sqlite.cycles.state, "current") : undefined,
    values.includes("next") ? adjacent("upcoming") : undefined,
    values.includes("previous") ? adjacent("closed") : undefined,
  );
}

function dueFilter(filter: IssueFilter["due"]) {
  if (filter === "none") return isNull(sqlite.issues.dueDate);
  if (filter === "overdue") return lt(sqlite.issues.dueDate, today());
  if (filter === "thisWeek") {
    const monday = new Date(`${today()}T00:00:00.000Z`);
    monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
    const sunday = new Date(monday);
    sunday.setUTCDate(sunday.getUTCDate() + 6);
    return and(
      gte(sqlite.issues.dueDate, monday.toISOString().slice(0, 10)),
      lte(sqlite.issues.dueDate, sunday.toISOString().slice(0, 10)),
    );
  }
  return undefined;
}

/** The project and WHERE clause of an issue list, as the PostgreSQL `issueConditions` builds them. */
export function issueConditionsSqlite(
  db: Reader,
  member: Member,
  filters: IssueFilter,
  parent?: string,
) {
  return Effect.gen(function* () {
    const org = member.organisationId;
    const self = member.id.toLowerCase();
    const policy = yield* sqliteInitiativeAuthorisation(db).scoped(member);
    const project = filters.project
      ? (yield* readProjectSqlite(db, member, filters.project)).project
      : null;
    if (!project && policy?.waiting) return yield* Effect.fail(waitingForInitiative());
    const q = filters.q?.trim().toLowerCase();
    const subscription = db
      .select({ id: sqlite.issueSubscriptions.issueId })
      .from(sqlite.issueSubscriptions)
      .where(
        and(
          eq(sqlite.issueSubscriptions.organisationId, org),
          eq(sqlite.issueSubscriptions.issueId, sqlite.issues.id),
          eq(sqlite.issueSubscriptions.userId, self),
          eq(sqlite.issueSubscriptions.subscribed, true),
        ),
      );
    return {
      project,
      where: and(
        eq(sqlite.issues.organisationId, org),
        visibleProjectFilterSqlite(policy, sqlite.projects.initiativeId),
        filters.includeArchived
          ? undefined
          : and(isNull(sqlite.issues.archivedAt), isNull(sqlite.projects.archivedAt)),
        project ? eq(sqlite.issues.projectId, project.id) : undefined,
        filters.projectIds
          ? inArray(sqlite.issues.projectId, canonical(filters.projectIds))
          : undefined,
        filters.milestone?.length
          ? inArray(sql`coalesce(${sqlite.issues.milestoneId}, 'none')`, filters.milestone)
          : undefined,
        filters.cycle?.length ? cycleFilter(db, filters.cycle, Boolean(project)) : undefined,
        filters.subscribed === undefined
          ? undefined
          : filters.subscribed
            ? exists(subscription)
            : notExists(subscription),
        filters.updatedSince
          ? gte(sqlite.issues.updatedAt, new Date(filters.updatedSince.epochMilliseconds))
          : undefined,
        filters.activitySince
          ? gte(sqlite.issues.lastActivityAt, new Date(filters.activitySince.epochMilliseconds))
          : undefined,
        filters.completedSince
          ? gte(sqlite.issues.completedAt, new Date(filters.completedSince.epochMilliseconds))
          : undefined,
        parent === "none"
          ? isNull(sqlite.issues.parentId)
          : parent
            ? eq(sqlite.issues.parentId, parent.toLowerCase())
            : undefined,
        filters.stateId ? eq(sqlite.issues.stateId, filters.stateId.toLowerCase()) : undefined,
        filters.stateType?.length ? inArray(sqlite.states.type, filters.stateType) : undefined,
        filters.state?.length
          ? or(
              inArray(sqlite.states.id, filters.state),
              inArray(
                sqlite.states.nameKey,
                filters.state.map((name) => name.toLowerCase()),
              ),
            )
          : undefined,
        filters.priority?.length ? inArray(sqlite.issues.priority, filters.priority) : undefined,
        or(
          personFilter(sqlite.issues.assigneeId, member.id, filters.assignee),
          filters.includeOwned ? eq(sqlite.issues.ownerId, self) : undefined,
        ),
        filters.readyForAgents === undefined
          ? undefined
          : eq(sqlite.issues.readyForAgents, filters.readyForAgents),
        filters.assigneeKind
          ? exists(
              db
                .select({ id: sqlite.users.id })
                .from(sqlite.users)
                .where(
                  and(
                    eq(sqlite.users.organisationId, org),
                    eq(sqlite.users.id, sqlite.issues.assigneeId),
                    filters.assigneeKind === "agent"
                      ? isNotNull(sqlite.users.agentRank)
                      : isNull(sqlite.users.agentRank),
                  ),
                ),
            )
          : undefined,
        personFilter(sqlite.issues.ownerId, member.id, filters.owner),
        personFilter(sqlite.issues.createdById, member.id, filters.creator),
        filters.type ? eq(sqlite.issues.type, filters.type) : undefined,
        filters.label?.length
          ? exists(
              db
                .select({ id: sqlite.issueLabels.issueId })
                .from(sqlite.issueLabels)
                .where(
                  and(
                    eq(sqlite.issueLabels.organisationId, org),
                    eq(sqlite.issueLabels.issueId, sqlite.issues.id),
                    inArray(sqlite.issueLabels.labelId, canonical(filters.label)),
                  ),
                ),
            )
          : undefined,
        q
          ? or(
              sql`instr(lower(${sqlite.issues.identifier}), ${q}) > 0`,
              sql`instr(${sqlite.issues.titleKey}, ${q}) > 0`,
              sql`instr(${sqlite.issues.summaryKey}, ${q}) > 0`,
              sql`instr(${sqlite.issues.descriptionKey}, ${q}) > 0`,
            )
          : undefined,
        dueFilter(filters.due),
      ),
    };
  });
}
