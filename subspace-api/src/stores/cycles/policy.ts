import { Effect } from "effect";
import type { Member } from "../../identity";
import { byKey, page } from "../../paging";
import { problem } from "../../problems";
import { type CycleSettings, projectDto } from "../../projects";
import { cycleStartDays } from "../../schema";
import { dateTimeOrNull, today } from "../../validation";
import type {
  CycleOutcome,
  CycleReads,
  CycleResultRow,
  CycleRow,
  CycleStore,
  IssueRow,
  IssueSummary,
  ProjectRow,
  StateType,
} from "./contract";

type Settings = typeof CycleSettings.Type;
export type CycleSettingsChange = Settings & {
  readonly version: number;
  readonly relayedCrew?: null;
};
export type CycleListQuery = { readonly limit?: number; readonly cursor?: string };
type CycleSkip = {
  readonly id: string;
  readonly identifier: string;
  readonly reason: "archived" | "otherProject" | "closed" | "otherCycle";
  readonly fromTrackerId: string | null;
};
type CycleView = {
  readonly state: StateType;
  readonly estimate: number | null;
  readonly outcome?: CycleOutcome;
};

const terminal = new Set(["completed", "canceled", "duplicate"]);

const shift = (date: string, days: number) =>
  new Date(Date.parse(date) + days * 86400_000).toISOString().slice(0, 10);

function nextStart(date: string, day: Settings["startDay"]) {
  const weekday = new Date(date).getUTCDay();
  return shift(date, (cycleStartDays.indexOf(day) + 1 - weekday + 7) % 7);
}

function readCycle(store: Pick<CycleReads, "cycle">, id: string) {
  return Effect.gen(function* () {
    const cycle = yield* store.cycle(id);
    if (!cycle) return yield* Effect.fail(problem(404, "Cycle not found."));
    return cycle;
  });
}

function readIssue(store: Pick<CycleReads, "issue">, reference: string) {
  return Effect.gen(function* () {
    const issue = yield* store.issue(reference);
    if (!issue) return yield* Effect.fail(problem(404, "Issue not found."));
    return issue;
  });
}

/** A cycle's issues as its progress counts them: the frozen results once it has closed. */
function cycleViews(store: Pick<CycleReads, "results" | "cycleIssues">, cycle: CycleRow) {
  return Effect.gen(function* () {
    if (cycle.state === "closed") {
      const rows = yield* store.results(cycle.id);
      return rows.map((row) => ({
        state: row.stateType,
        estimate: row.points,
        outcome: row.outcome,
      }));
    }
    const rows = yield* store.cycleIssues(cycle.id);
    return rows.map(({ issue, state }) => ({
      state: state.type,
      estimate: issue.estimate,
      outcome: undefined,
    }));
  });
}

function cycleDetailDto(cycle: CycleRow, project: ProjectRow, rows: readonly CycleView[]) {
  const closed = cycle.state === "closed";
  const counted = rows.filter((row) => row.state !== "canceled" && row.state !== "duplicate");
  const completed = counted.filter((row) => row.state === "completed");
  const started = counted.filter((row) => row.state === "started").length;
  const sum = (list: readonly { estimate: number | null }[]) =>
    list.reduce((total, row) => total + (row.estimate ?? 0), 0);
  return {
    id: cycle.id,
    projectId: project.id,
    projectKey: project.key,
    number: cycle.number,
    state: cycle.state,
    startDate: cycle.startDate,
    endDate: cycle.endDate,
    startsOn: cycle.startDate,
    endsOn: cycle.endDate,
    finishedAt: dateTimeOrNull(cycle.finishedAt),
    finishedEarly: cycle.finishedEarly,
    carriedToNumber: cycle.carriedToNumber,
    progress: {
      counted: counted.length,
      completed: completed.length,
      started,
      toDo: counted.length - completed.length - started,
      canceled: rows.length - counted.length,
      carriedOver: rows.filter((row) => row.outcome === "carriedOver").length,
      notCompleted: rows.filter((row) => row.outcome === "notCompleted").length,
      points:
        project.estimateScale === "notUsed" && !closed
          ? null
          : {
              total: sum(counted),
              completed: sum(completed),
            },
    },
  };
}

function cycleDetailOf(
  store: Pick<CycleReads, "results" | "cycleIssues">,
  cycle: CycleRow,
  project: ProjectRow,
) {
  return Effect.map(cycleViews(store, cycle), (rows) => cycleDetailDto(cycle, project, rows));
}

function cycleAudit(
  store: Pick<CycleStore, "audit">,
  cycle: CycleRow,
  action: string,
  changes: Record<string, unknown> = {},
) {
  return store.audit({
    action,
    projectId: cycle.projectId,
    entityType: "IssueCycle",
    entityId: cycle.id,
    summary: "Changed issue cycle planning.",
    changes,
  });
}

function assignCycle(
  store: Pick<CycleStore, "assignIssue" | "recordActivity">,
  issue: IssueRow,
  next: CycleRow | null,
  joinedAt?: Date,
) {
  return Effect.gen(function* () {
    yield* store.assignIssue(issue, next?.id ?? null, next ? (joinedAt ?? new Date()) : null);
    yield* store.recordActivity(issue.id, "issue.changed", {
      fields: ["cycleId"],
      previousCycleId: issue.cycleId,
      cycleId: next?.id ?? null,
    });
  });
}

function closeCycle(
  store: CycleStore,
  project: ProjectRow,
  cycle: CycleRow,
  next?: CycleRow,
  early = false,
) {
  return Effect.gen(function* () {
    const carry = !early && project.cycleSettings.carryOver && next;
    let released = 0;
    for (const { issue, state } of yield* store.cycleIssues(cycle.id)) {
      const closed = terminal.has(state.type);
      const outcome =
        state.type === "completed"
          ? ("completed" as const)
          : closed
            ? ("canceled" as const)
            : carry
              ? ("carriedOver" as const)
              : ("notCompleted" as const);
      yield* store.insertResult({
        projectId: project.id,
        cycleId: cycle.id,
        issueId: issue.id,
        stateType: state.type,
        stateName: state.name,
        points: project.estimateScale === "notUsed" ? null : issue.estimate,
        outcome,
        joinedAfterStart: Boolean(
          issue.cycleJoinedAt &&
          issue.cycleJoinedAt.valueOf() >= Date.parse(shift(cycle.startDate, 1)),
        ),
      });
      if (!closed) {
        yield* assignCycle(
          store,
          issue,
          carry || null,
          carry ? new Date(carry.startDate) : undefined,
        );
        if (!carry) released++;
      }
    }
    yield* store.finishCycle(project.id, cycle.id, {
      finishedAt: new Date(),
      early,
      carriedToNumber: carry ? carry.number : null,
    });
    yield* cycleAudit(store, cycle, "cycleFinished", {
      early,
      carriedToNumber: carry ? carry.number : null,
    });
    return released;
  });
}

function removePending(store: CycleStore, cycle: CycleRow) {
  return Effect.gen(function* () {
    const enrolled = yield* store.enrolledIssues(cycle.id);
    for (const issue of enrolled) yield* assignCycle(store, issue, null);
    yield* store.deleteCycle(cycle.projectId, cycle.id);
    yield* cycleAudit(store, cycle, "cycleDeleted");
    return enrolled.length;
  });
}

function reconcile(store: CycleStore, project: ProjectRow, updated: boolean) {
  return Effect.gen(function* () {
    const changes = { cyclesCreated: 0, cyclesRemoved: 0, cyclesRedated: 0, issuesReleased: 0 };
    const rows = [...(yield* store.projectCycles(project.id))];
    const config = project.cycleSettings;
    let current = rows.find((row) => row.state === "current");
    const pending = rows.filter(({ state }) => state === "upcoming");
    if (!config.enabled) {
      if (current)
        changes.issuesReleased += yield* closeCycle(store, project, current, undefined, true);
      for (const cycle of pending) changes.issuesReleased += yield* removePending(store, cycle);
      changes.cyclesRemoved = pending.length;
      return changes;
    }
    let number = Math.max(project.lastCycleNumber, rows.at(-1)?.number ?? 0);
    const date = today();
    let lastEnd = rows.findLast(({ state }) => state === "closed")?.endDate;
    for (const cycle of pending.splice(config.cyclesAhead)) {
      changes.issuesReleased += yield* removePending(store, cycle);
      changes.cyclesRemoved++;
    }
    if (updated && pending.length) {
      let end = current?.endDate ?? lastEnd;
      for (const cycle of pending) {
        const startDate = nextStart(end && end >= date ? shift(end, 1) : date, config.startDay);
        const endDate = shift(startDate, config.lengthWeeks * 7 - 1);
        end = endDate;
        if (cycle.startDate === startDate && cycle.endDate === endDate) continue;
        yield* store.redateCycle(project.id, cycle.id, { startDate, endDate });
        cycle.startDate = startDate;
        cycle.endDate = endDate;
        changes.cyclesRedated++;
        yield* cycleAudit(store, cycle, "cycleRedated", { startDate, endDate });
      }
    }
    for (let boundary = 0; boundary < 60; boundary++) {
      if (current && current.endDate < date && pending.length) {
        changes.issuesReleased += yield* closeCycle(store, project, current, pending[0]);
        lastEnd = current.endDate;
        current = undefined;
        continue;
      }
      if (!current && pending[0] && pending[0].startDate <= date) {
        current = pending.shift()!;
        current.state = "current";
        yield* store.startCycle(project.id, current.id);
        yield* cycleAudit(store, current, "cycleStarted");
        continue;
      }
      if (pending.length >= config.cyclesAhead) break;
      const previous = pending.at(-1)?.endDate ?? current?.endDate ?? lastEnd;
      const startDate = nextStart(
        previous && (current || previous >= date) ? shift(previous, 1) : date,
        config.startDay,
      );
      const cycle = yield* store.insertCycle({
        projectId: project.id,
        number: ++number,
        startDate,
        endDate: shift(startDate, config.lengthWeeks * 7 - 1),
      });
      pending.push(cycle!);
      yield* cycleAudit(store, cycle!, "cycleCreated");
      changes.cyclesCreated++;
    }
    if (number !== project.lastCycleNumber) yield* store.setLastCycleNumber(project.id, number);
    return changes;
  });
}

/** Saves a schedule change, then advances the project's cycles in the caller's write transaction. */
export function reconcileCyclesWith(
  store: CycleStore,
  reference: string,
  input?: CycleSettingsChange,
) {
  return Effect.gen(function* () {
    yield* store.lockIssues();
    const { project, lead, actor, policy } = yield* store.requireProjectWrite(reference);
    if (project.archivedAt)
      return yield* Effect.fail(problem(409, "Unarchive the project before scheduling cycles."));
    let active = project;
    if (input) {
      const { version, relayedCrew: _relay, ...cycleSettings } = input;
      if (actor.agentRank || (actor.role !== "admin" && actor.id !== project.leadId))
        return yield* Effect.fail(
          problem(403, "Cycle settings require the human project lead or an administrator."),
        );
      if (version !== project.version)
        return yield* Effect.fail(problem(409, "The project version is stale.", project.version));
      if (
        Object.entries(cycleSettings).some(
          ([key, value]) => project.cycleSettings[key as keyof Settings] !== value,
        )
      ) {
        const saved = yield* store.saveSettings(project.id, cycleSettings, version);
        active = saved!;
        yield* store.audit({
          action: "cycleSettingsUpdated",
          entityType: "Project",
          entityId: project.id,
          projectId: project.id,
          summary: "Changed the project cycle schedule.",
          changes: cycleSettings,
        });
      }
    }
    const redated =
      active !== project &&
      (active.cycleSettings.lengthWeeks !== project.cycleSettings.lengthWeeks ||
        active.cycleSettings.startDay !== project.cycleSettings.startDay);
    const changes = yield* reconcile(store, active, redated);
    return { project: projectDto(active, lead, policy, actor), changes };
  });
}

export function cycleDetailWith(store: CycleReads, id: string) {
  return Effect.gen(function* () {
    const cycle = yield* readCycle(store, id);
    const { project } = yield* store.project(cycle.projectId);
    return yield* cycleDetailOf(store, cycle, project);
  });
}

/** Adds the eligible issues and reports the rest, in the caller's write transaction. */
export function addCycleIssuesWith(store: CycleStore, id: string, references: readonly string[]) {
  return Effect.gen(function* () {
    yield* store.lockIssues();
    const cycle = yield* readCycle(store, id);
    const { project } = yield* store.requireProjectWrite(cycle.projectId);
    if (cycle.state === "closed" || project.archivedAt)
      return yield* Effect.fail(
        problem(409, "Choose a current or upcoming cycle in an active project."),
      );
    const selected = yield* Effect.forEach(references, (ref) => readIssue(store, ref));
    const ids = selected.map((issue) => issue.id);
    if (new Set(ids).size !== ids.length)
      return yield* Effect.fail(problem(400, "Choose each issue once."));
    const tracks = new Set(
      selected
        .filter(
          (issue) =>
            issue.type === "tracker" && !issue.archivedAt && issue.projectId === project.id,
        )
        .map((issue) => issue.id),
    );
    const rows = yield* store.candidates(ids, [...tracks]);
    const skipped: CycleSkip[] = [];
    const eligible: IssueRow[] = [];
    for (const { issue, state, previous } of rows) {
      if (tracks.has(issue.id) || issue.cycleId === cycle.id) continue;
      const reason = issue.archivedAt
        ? "archived"
        : issue.projectId !== project.id
          ? "otherProject"
          : terminal.has(state.type)
            ? "closed"
            : previous && previous.state !== "closed"
              ? "otherCycle"
              : null;
      if (reason)
        skipped.push({
          id: issue.id,
          identifier: issue.identifier,
          reason,
          fromTrackerId: tracks.has(issue.parentId ?? "") ? issue.parentId : null,
        });
      else if (issue.type === "issue") eligible.push(issue);
    }
    if (eligible.length > 500)
      return yield* Effect.fail(problem(400, "Add at most 500 issues at a time."));
    for (const issue of eligible) yield* assignCycle(store, issue, cycle);
    if (eligible.length)
      yield* cycleAudit(store, cycle, "cycleIssuesAdded", {
        added: eligible.length,
        skipped: skipped.length,
      });
    return {
      cycle: yield* cycleDetailOf(store, cycle, project),
      added: eligible.length,
      skipped: skipped.slice(0, 100),
      skippedCount: skipped.length,
    };
  });
}

export function listCycleResultsWith(
  store: CycleReads,
  member: Pick<Member, "organisationId">,
  id: string,
  query: CycleListQuery,
) {
  return Effect.gen(function* () {
    const cycle = yield* readCycle(store, id);
    yield* store.project(cycle.projectId);
    const rows = [...(yield* store.results(id))];
    const key = (row: CycleResultRow) => row.issueId;
    const result = yield* page(
      rows.sort(byKey(key)),
      { org: member.organisationId, cycleResults: id },
      key,
      query.limit,
      query.cursor,
    );
    const byId = new Map(result.items.map((row) => [row.issueId, row]));
    const items = yield* store.issueSummaries(result.items.map(({ issueId }) => issueId));
    return {
      ...result,
      items: items.map((issue) => {
        const { stateType, stateName, points, outcome, joinedAfterStart } = byId.get(issue.id)!;
        return { ...issue, stateType, stateName, points, outcome, joinedAfterStart };
      }),
    };
  });
}

export function listCycleTrackersWith(
  store: CycleReads,
  member: Pick<Member, "organisationId">,
  id: string,
  query: CycleListQuery,
) {
  return Effect.gen(function* () {
    const cycle = yield* readCycle(store, id);
    yield* store.project(cycle.projectId);
    const enrolled =
      cycle.state === "closed"
        ? yield* store.frozenIssues(id)
        : (yield* store.cycleIssues(id)).map(({ issue, state }) => ({
            issue,
            state: state.type,
          }));
    const grouped = Map.groupBy(enrolled, ({ issue }) => issue.parentId);
    const trackers = yield* store.issueSummaries(
      [...grouped.keys()].filter((parentId) => parentId !== null),
    );
    const key = (row: IssueSummary) => row.identifier;
    const result = yield* page(
      trackers.filter(({ type, archivedAt }) => type === "tracker" && !archivedAt).sort(byKey(key)),
      { org: member.organisationId, cycleTrackers: id },
      key,
      query.limit,
      query.cursor,
    );
    return {
      ...result,
      items: result.items.map((tracker) => {
        const items = grouped.get(tracker.id) ?? [];
        return {
          ...tracker,
          inCycle: items.length,
          completedInCycle: items.filter(({ state }) => state === "completed").length,
        };
      }),
    };
  });
}
