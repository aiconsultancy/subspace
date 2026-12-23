import { withCrew } from "../../crew";
import { Effect } from "effect";
import type { Member } from "../../identity";
import { planningAnchor, planningPage } from "../planning-page";
import { problem } from "../../problems";
import { milestoneComplete, milestoneDto, milestoneStatus } from "../../projects";
import { isUuid, today } from "../../validation";
import type { ProjectReads } from "../project-access/contract";
import { readProjectForWriteWith, readProjectWith } from "../project-access/policy";
import { issueActivityInput } from "../issue-activity/activity";
import type {
  MilestoneFields,
  MilestoneProgress,
  MilestoneReads,
  MilestoneStore,
} from "./contract";

export type MilestoneListQuery = {
  readonly cursor?: string | undefined;
  readonly limit?: number | undefined;
  readonly milestoneId?: string | undefined;
  readonly includeContent?: boolean | undefined;
  readonly sort?: "order" | "date" | undefined;
  readonly from?: string | undefined;
  readonly through?: string | undefined;
};

export type MilestoneCreate = MilestoneFields &
  Pick<Member, "relayedCrew"> & { readonly position?: number | undefined };

export type MilestoneWrite = Pick<Member, "relayedCrew"> & {
  readonly version: number;
  readonly name?: string | undefined;
  readonly description?: string | null | undefined;
  readonly targetDate?: string | null | undefined;
  readonly completed?: boolean | undefined;
  readonly move?: "up" | "down" | undefined;
  readonly remove?: boolean | undefined;
};

/** Run inside the caller's write lock, so the project and its milestones do not change under it. */
function writableProject(store: ProjectReads, member: Member, reference: string) {
  return Effect.gen(function* () {
    const { project } = yield* readProjectForWriteWith(store, member, reference);
    if (project.archivedAt)
      return yield* Effect.fail(
        problem(409, "Unarchive the project before changing its planning records."),
      );
    return project;
  });
}

function milestoneProgressFor(
  store: Pick<MilestoneReads, "progress">,
  organisationId: string,
  projectId: string,
  ids: readonly string[],
) {
  return ids.length
    ? store.progress(organisationId, projectId, ids)
    : Effect.succeed(new Map<string, MilestoneProgress>());
}

function planningAudit(
  store: Pick<MilestoneStore, "audit">,
  member: Member,
  projectId: string,
  action: string,
  entityId: string,
) {
  return store.audit(member, {
    action,
    entityType: "ProjectMilestone",
    entityId,
    projectId,
    summary: "Changed a project planning record.",
    changes: {},
  });
}

export function listMilestonesWith(
  store: MilestoneReads,
  member: Member,
  reference: string,
  query: MilestoneListQuery,
) {
  return Effect.gen(function* () {
    const organisationId = member.organisationId;
    const { project } = yield* readProjectWith(store, member, reference);
    const { from, through, limit = 50 } = query;
    if ((from === undefined) !== (through === undefined) || (from && through && from > through))
      return yield* Effect.fail(
        problem(400, "Supply from and through together in ascending date order."),
      );
    const byDate = query.sort === "date";
    const milestoneId = query.milestoneId?.toLowerCase();
    const scope = {
      project: project.id,
      milestoneId,
      from,
      through,
      sort: byDate ? "date" : undefined,
      includeContent: query.includeContent === false ? false : undefined,
    };
    const after = yield* planningAnchor(scope, query.cursor, byDate ? "nullableDate" : "number");
    const rows = yield* store.pageRows(organisationId, project.id, {
      milestoneId,
      from,
      through,
      byDate,
      after,
      limit,
    });
    const result = planningPage(rows, limit, scope, (row) =>
      byDate ? row.targetDate : row.sortOrder,
    );
    const day = today();
    const statuses = yield* store.statusRows(organisationId, project.id);
    const progress = yield* milestoneProgressFor(
      store,
      organisationId,
      project.id,
      statuses.map((row) => row.id),
    );
    let doneCount = 0;
    let next: string | undefined;
    for (const row of statuses) {
      const status = milestoneStatus(
        row,
        milestoneComplete(progress.get(row.id)),
        day,
        next === undefined,
      );
      if (status === "done") doneCount++;
      if (status === "next") next = row.id;
    }
    const people = new Map((yield* store.people(organisationId)).map((entry) => [entry.id, entry]));
    return {
      ...result,
      items: result.items.map((row) =>
        milestoneDto(
          row,
          row.completedById ? people.get(row.completedById) : undefined,
          query.includeContent !== false,
          progress.get(row.id),
          row.id === next,
          day,
        ),
      ),
      totalCount: statuses.length,
      doneCount,
      today: day,
      timeZone: "UTC" as const,
    };
  });
}

/** Run inside the caller's write lock; the milestone and the renumbering of its neighbours commit together. */
export function createMilestoneWith(
  store: MilestoneStore,
  caller: Member,
  reference: string,
  input: MilestoneCreate,
) {
  return Effect.gen(function* () {
    const { relayedCrew, position, ...fields } = input;
    const member = yield* withCrew(caller, relayedCrew);
    const organisationId = member.organisationId;
    const { project } = yield* readProjectForWriteWith(store, member, reference);
    if (project.archivedAt)
      return yield* Effect.fail(problem(409, "Unarchive the project before adding milestones."));
    const rows = [...(yield* store.orderedRows(organisationId, project.id))];
    const index = (position ?? rows.length + 1) - 1;
    if (index > rows.length)
      return yield* Effect.fail(problem(400, "Choose a milestone position within the project."));
    const row = yield* store.insert(organisationId, project.id, {
      ...fields,
      sortOrder: index + 1,
    });
    if (!row) return yield* Effect.fail(problem(500, "The milestone could not be created."));
    rows.splice(index, 0, row);
    for (const [order, entry] of rows.entries()) {
      if (entry.id === row.id || entry.sortOrder === order + 1) continue;
      yield* store.renumber(organisationId, project.id, entry.id, order + 1);
    }
    yield* store.audit(member, {
      action: "milestoneCreated",
      entityType: "ProjectMilestone",
      entityId: row.id,
      projectId: project.id,
      summary: "Created a project milestone.",
      changes: {},
    });
    return milestoneDto(row);
  });
}

/**
 * Run inside the caller's write lock; the milestone, any moved neighbour, unlinked issues and their
 * activity and audit commit together. The milestone is matched by exact string, as it always was.
 */
export function changeMilestoneWith(
  store: MilestoneStore,
  caller: Member,
  reference: string,
  id: string,
  input: MilestoneWrite,
) {
  return Effect.gen(function* () {
    const { relayedCrew, version, completed, move, remove, ...fields } = input;
    const member = yield* withCrew(caller, relayedCrew);
    const organisationId = member.organisationId;
    const project = yield* writableProject(store, member, reference);
    // Non-UUID internal input keeps the old path rather than binding an unsafe UUID shape.
    const rows = yield* isUuid(id) && (input.remove || !input.move)
      ? store.listRows(organisationId, project.id, id)
      : store.orderedRows(organisationId, project.id);
    const index = rows.findIndex((row) => row.id === id);
    const before = rows[index];
    if (!before) return yield* Effect.fail(problem(404, "Milestone not found."));
    if (before.version !== version)
      return yield* Effect.fail(problem(409, "The milestone version is stale.", before.version));
    if (remove) {
      const cleared = yield* store.clearIssues(organisationId, project.id, id);
      for (const issue of cleared)
        yield* store.recordActivity(
          issueActivityInput(member, issue.id, "issue.changed", {
            fields: ["milestoneId"],
            previousMilestoneId: id,
          }),
        );
      yield* store.remove(organisationId, project.id, id);
      yield* planningAudit(store, member, project.id, "milestoneDeleted", id);
      return milestoneDto(before);
    }
    if (!Object.keys(fields).length && completed === undefined && !move)
      return yield* Effect.fail(problem(400, "Supply a milestone field to update."));
    const progress = (yield* milestoneProgressFor(store, organisationId, project.id, [id])).get(id);
    if (completed === false && progress && progress.done > 0 && progress.done === progress.total)
      return yield* Effect.fail(
        problem(400, "Reopen a completed issue before reopening this milestone."),
      );
    const neighbor = move ? rows[index + (move === "up" ? -1 : 1)] : undefined;
    const saved = yield* store.update(organisationId, project.id, id, {
      ...fields,
      version: before.version + 1,
      sortOrder: neighbor?.sortOrder,
      completedAt:
        completed === undefined ? undefined : completed ? (before.completedAt ?? new Date()) : null,
      completedById:
        completed === undefined
          ? undefined
          : completed
            ? (before.completedById ?? member.id)
            : null,
    });
    if (neighbor)
      yield* store.swapSortOrder(
        organisationId,
        project.id,
        neighbor.id,
        before.sortOrder,
        neighbor.version + 1,
      );
    yield* planningAudit(store, member, project.id, "milestoneUpdated", id);
    const [author] = saved?.completedById
      ? yield* store.mentionPeople(member, [saved.completedById])
      : [];
    return milestoneDto(saved!, author, true, progress);
  });
}
