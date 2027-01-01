import { agentNameValues } from "../src/db/sqlite-agent-name";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  addCycleIssues,
  cycleDetail,
  listCycleResults,
  listCycleTrackers,
  reconcileCycles,
} from "../src/cycles";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import type { SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import * as postgres from "../src/schema";
import { addCycleIssuesWith, reconcileCyclesWith } from "../src/stores/cycles/policy";
import { cyclesPostgres } from "../src/stores/cycles/postgres";
import {
  addCycleIssuesSqlite,
  cyclesSqlite,
  reconcileCyclesSqlite,
} from "../src/stores/cycles/sqlite";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { today } from "../src/validation";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

type Settings = NonNullable<Parameters<typeof reconcileCycles>[2]>;
type Query = { readonly limit?: number; readonly cursor?: string };
type Changes = {
  cyclesCreated: number;
  cyclesRemoved: number;
  cyclesRedated: number;
  issuesReleased: number;
};
type Detail = {
  id: string;
  number: number;
  state: string;
  progress: {
    counted: number;
    completed: number;
    started: number;
    toDo: number;
    canceled: number;
    carriedOver: number;
    notCompleted: number;
    points: { total: number; completed: number } | null;
  };
};
type Added = {
  cycle: Detail;
  added: number;
  skippedCount: number;
  skipped: { id: string; identifier: string; reason: string; fromTrackerId: string | null }[];
};
type ResultItem = {
  id: string;
  identifier: string;
  stateType: string;
  stateName: string;
  points: number | null;
  outcome: string;
  joinedAfterStart: boolean;
};
type TrackerItem = { id: string; identifier: string; inCycle: number; completedInCycle: number };
type Page<T> = { items: T[]; nextCursor: string | null };
type CycleView = {
  id: string;
  number: number;
  state: string;
  startDate: string;
  endDate: string;
  finishedAt: Date | null;
  finishedEarly: boolean;
  carriedToNumber: number | null;
};
type IssueView = {
  id: string;
  cycleId: string | null;
  cycleJoinedAt: Date | null;
  version: number;
};
type ResultView = {
  issueId: string;
  stateType: string;
  points: number | null;
  outcome: string;
  joinedAfterStart: boolean;
};
type ProjectView = {
  version: number;
  lastCycleNumber: number;
  cycleSettings: Record<string, unknown>;
};
type AuditView = { entityType: string; action: string };
type CycleSeed = {
  id: string;
  projectId: string;
  number: number;
  state: "current" | "upcoming" | "closed";
  startDate: string;
  endDate: string;
  finishedAt?: Date | null;
};
type IssueSeed = {
  id: string;
  projectId: string;
  number: number;
  identifier: string;
  stateId: string;
  estimate?: number | null;
  cycleId?: string | null;
  cycleJoinedAt?: Date | null;
  archivedAt?: Date | null;
  parentId?: string | null;
  type?: "issue" | "tracker";
};
type ResultSeed = {
  projectId: string;
  cycleId: string;
  issueId: string;
  stateType: "unstarted" | "started" | "completed" | "canceled";
  stateName: string;
  points: number | null;
  outcome: "completed" | "canceled" | "notCompleted";
};
type Backend = {
  readonly setup: () => Effect.Effect<void, unknown>;
  readonly changeProject: (
    id: string,
    changes: {
      lastCycleNumber?: number;
      archivedAt?: Date | null;
      cycleSettings?: Omit<Settings, "version">;
    },
  ) => Effect.Effect<void, unknown>;
  readonly seedCycle: (row: CycleSeed) => Effect.Effect<void, unknown>;
  readonly seedIssue: (row: IssueSeed) => Effect.Effect<void, unknown>;
  readonly seedResult: (row: ResultSeed) => Effect.Effect<void, unknown>;
  readonly changeIssue: (
    identifier: string,
    changes: { stateId?: string },
  ) => Effect.Effect<void, unknown>;
  readonly reconcile: (
    actor: string,
    reference: string,
    input?: Settings,
  ) => Effect.Effect<{ changes: Changes }, unknown>;
  readonly reconcileThenFail: (
    actor: string,
    reference: string,
    input?: Settings,
  ) => Effect.Effect<unknown, unknown>;
  readonly add: (
    actor: string,
    cycleId: string,
    references: readonly string[],
  ) => Effect.Effect<Added, unknown>;
  readonly addThenFail: (
    actor: string,
    cycleId: string,
    references: readonly string[],
  ) => Effect.Effect<unknown, unknown>;
  readonly detail: (actor: string, cycleId: string) => Effect.Effect<Detail, unknown>;
  readonly results: (
    actor: string,
    cycleId: string,
    query?: Query,
  ) => Effect.Effect<Page<ResultItem>, unknown>;
  readonly trackers: (
    actor: string,
    cycleId: string,
    query?: Query,
  ) => Effect.Effect<Page<TrackerItem>, unknown>;
  readonly projectRow: (id: string) => Effect.Effect<ProjectView, unknown>;
  readonly cycleRows: (projectId: string) => Effect.Effect<CycleView[], unknown>;
  readonly issueRow: (identifier: string) => Effect.Effect<IssueView, unknown>;
  readonly resultRows: (cycleId: string) => Effect.Effect<ResultView[], unknown>;
  readonly audits: () => Effect.Effect<AuditView[], unknown>;
  readonly activity: (identifier: string) => Effect.Effect<string[], unknown>;
};
type Harness = (use: (backend: Backend) => Effect.Effect<void, unknown>) => Promise<void>;

const id = (n: number) =>
  `00000000-0000-4000-8000-${(0xd00000 + n).toString(16).padStart(12, "0")}`;
const ids = {
  org: id(1),
  foreignOrg: id(2),
  owner: id(3),
  lead: id(4),
  editor: id(5),
  captain: id(6),
  foreign: id(7),
  cyc: id(10),
  oth: id(11),
  arc: id(12),
  foreignProject: id(13),
  states: {
    backlog: id(20),
    todo: id(21),
    started: id(22),
    completed: id(23),
    canceled: id(24),
    duplicate: id(25),
    otherBacklog: id(26),
    archivedBacklog: id(27),
    foreign: id(28),
  },
};
const cycleIds = {
  past: id(100),
  next: id(101),
  target: id(102),
  closed: id(103),
  arc: id(104),
  other: id(105),
};
const issueId = (n: number) => id(300 + n);
const missing = id(999);
const cycleSettings = {
  enabled: true,
  lengthWeeks: 1,
  startDay: "monday",
  cyclesAhead: 1,
  carryOver: true,
} as const;
const schedule: Settings = { ...cycleSettings, version: 1 };
const rolledBack = () => new Error("rolled back");

const day = (offset: number) =>
  new Date(Date.parse(today()) + offset * 86400_000).toISOString().slice(0, 10);
const midnight = (offset: number) => new Date(Date.parse(day(offset)));

const stateRows = [
  { id: ids.states.backlog, projectId: ids.cyc, name: "Backlog", type: "backlog", isDefault: true },
  { id: ids.states.todo, projectId: ids.cyc, name: "Todo", type: "unstarted", isDefault: false },
  {
    id: ids.states.started,
    projectId: ids.cyc,
    name: "In progress",
    type: "started",
    isDefault: false,
  },
  {
    id: ids.states.completed,
    projectId: ids.cyc,
    name: "Done",
    type: "completed",
    isDefault: false,
  },
  {
    id: ids.states.canceled,
    projectId: ids.cyc,
    name: "Canceled",
    type: "canceled",
    isDefault: false,
  },
  {
    id: ids.states.duplicate,
    projectId: ids.cyc,
    name: "Duplicate",
    type: "duplicate",
    isDefault: false,
  },
  {
    id: ids.states.otherBacklog,
    projectId: ids.oth,
    name: "Backlog",
    type: "backlog",
    isDefault: true,
  },
  {
    id: ids.states.archivedBacklog,
    projectId: ids.arc,
    name: "Backlog",
    type: "backlog",
    isDefault: true,
  },
  {
    id: ids.states.foreign,
    projectId: ids.foreignProject,
    name: "Backlog",
    type: "backlog",
    isDefault: true,
  },
] as const;

const stateOrg = (projectId: string) =>
  projectId === ids.foreignProject ? ids.foreignOrg : ids.org;

function cases(harness: Harness) {
  test("rolls a finished cycle over, carrying open work and freezing its results", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* seedRollover(backend);
        const result = yield* backend.reconcile(ids.lead, "CYC");
        expect(result.changes).toEqual({
          cyclesCreated: 1,
          cyclesRemoved: 0,
          cyclesRedated: 0,
          issuesReleased: 0,
        });
        const cycles = yield* backend.cycleRows(ids.cyc);
        expect(
          cycles.map(({ number, state, carriedToNumber, finishedEarly }) => ({
            number,
            state,
            carriedToNumber,
            finishedEarly,
          })),
        ).toEqual([
          { number: 1, state: "closed", carriedToNumber: 2, finishedEarly: false },
          { number: 2, state: "current", carriedToNumber: null, finishedEarly: false },
          { number: 3, state: "upcoming", carriedToNumber: null, finishedEarly: false },
        ]);
        expect(cycles[0]!.finishedAt).not.toBeNull();
        expect(cycles[2]!.startDate > cycles[1]!.endDate).toBe(true);
        expect(new Date(cycles[2]!.startDate).getUTCDay()).toBe(1);

        const carried = yield* backend.issueRow("CYC-1");
        expect(carried).toMatchObject({ cycleId: cycleIds.next, version: 2 });
        expect(carried.cycleJoinedAt?.getTime()).toBe(Date.parse(cycles[1]!.startDate));
        expect(yield* backend.issueRow("CYC-4")).toMatchObject({
          cycleId: cycleIds.next,
          version: 2,
        });
        expect(yield* backend.issueRow("CYC-2")).toMatchObject({
          cycleId: cycleIds.past,
          version: 1,
        });
        expect(yield* backend.issueRow("CYC-3")).toMatchObject({
          cycleId: cycleIds.past,
          version: 1,
        });

        const past = yield* backend.results(ids.lead, cycleIds.past);
        expect(
          past.items.map(({ identifier, stateType, outcome, points }) => ({
            identifier,
            stateType,
            outcome,
            points,
          })),
        ).toEqual([
          { identifier: "CYC-1", stateType: "started", outcome: "carriedOver", points: 3 },
          { identifier: "CYC-2", stateType: "completed", outcome: "completed", points: 5 },
          { identifier: "CYC-3", stateType: "canceled", outcome: "canceled", points: 8 },
          { identifier: "CYC-4", stateType: "unstarted", outcome: "carriedOver", points: 2 },
        ]);
        expect(past.nextCursor).toBeNull();
        expect((yield* backend.detail(ids.lead, cycleIds.past)).progress).toEqual({
          counted: 3,
          completed: 1,
          started: 1,
          toDo: 1,
          canceled: 1,
          carriedOver: 2,
          notCompleted: 0,
          points: { total: 10, completed: 5 },
        });
        expect((yield* backend.detail(ids.lead, cycleIds.next)).progress).toEqual({
          counted: 2,
          completed: 0,
          started: 1,
          toDo: 1,
          canceled: 0,
          carriedOver: 0,
          notCompleted: 0,
          points: { total: 5, completed: 0 },
        });
        expect(cycleAudits(yield* backend.audits())).toEqual([
          "cycleCreated",
          "cycleFinished",
          "cycleStarted",
        ]);
      }),
    ));

  test("releases open work when carry-over is off and the cycle ends", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* seedRollover(backend);
        yield* backend.changeProject(ids.cyc, {
          cycleSettings: { ...cycleSettings, carryOver: false },
        });
        const result = yield* backend.reconcile(ids.lead, "CYC");
        expect(result.changes).toEqual({
          cyclesCreated: 1,
          cyclesRemoved: 0,
          cyclesRedated: 0,
          issuesReleased: 2,
        });
        expect(yield* backend.issueRow("CYC-1")).toMatchObject({
          cycleId: null,
          cycleJoinedAt: null,
          version: 2,
        });
        expect(yield* backend.issueRow("CYC-4")).toMatchObject({ cycleId: null, version: 2 });
        expect((yield* backend.cycleRows(ids.cyc))[0]).toMatchObject({
          state: "closed",
          finishedEarly: false,
          carriedToNumber: null,
        });
        const past = yield* backend.results(ids.lead, cycleIds.past);
        expect(past.items.map(({ identifier, outcome }) => [identifier, outcome])).toEqual([
          ["CYC-1", "notCompleted"],
          ["CYC-2", "completed"],
          ["CYC-3", "canceled"],
          ["CYC-4", "notCompleted"],
        ]);
        expect((yield* backend.detail(ids.lead, cycleIds.past)).progress).toMatchObject({
          carriedOver: 0,
          notCompleted: 2,
        });
      }),
    ));

  test("redates upcoming cycles when the cycle length changes", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        yield* backend.seedCycle({
          id: cycleIds.past,
          projectId: ids.cyc,
          number: 1,
          state: "current",
          startDate: day(-3),
          endDate: day(3),
        });
        yield* backend.seedCycle({
          id: cycleIds.next,
          projectId: ids.cyc,
          number: 2,
          state: "upcoming",
          startDate: day(4),
          endDate: day(10),
        });
        const result = yield* backend.reconcile(ids.lead, "CYC", { ...schedule, lengthWeeks: 2 });
        expect(result.changes).toEqual({
          cyclesCreated: 0,
          cyclesRemoved: 0,
          cyclesRedated: 1,
          issuesReleased: 0,
        });
        const next = (yield* backend.cycleRows(ids.cyc))[1]!;
        expect(new Date(next.startDate).getUTCDay()).toBe(1);
        expect(Date.parse(next.endDate) - Date.parse(next.startDate)).toBe(13 * 86400_000);
        expect(cycleAudits(yield* backend.audits())).toContain("cycleRedated");
      }),
    ));

  test("finishes early when the schedule is switched off, releasing open work", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* seedCurrentCycle(backend);
        const result = yield* backend.reconcile(ids.lead, "CYC", { ...schedule, enabled: false });
        expect(result.changes).toEqual({
          cyclesCreated: 0,
          cyclesRemoved: 1,
          cyclesRedated: 0,
          issuesReleased: 2,
        });
        expect(yield* backend.projectRow(ids.cyc)).toMatchObject({
          version: 2,
          cycleSettings: { enabled: false },
        });
        expect(yield* backend.cycleRows(ids.cyc)).toEqual([
          expect.objectContaining({
            id: cycleIds.target,
            state: "closed",
            finishedEarly: true,
            carriedToNumber: null,
          }),
        ]);
        expect(yield* backend.issueRow("CYC-1")).toMatchObject({
          cycleId: null,
          cycleJoinedAt: null,
          version: 2,
        });
        expect(yield* backend.issueRow("CYC-2")).toMatchObject({ cycleId: null, version: 2 });
        expect(yield* backend.issueRow("CYC-3")).toMatchObject({
          cycleId: cycleIds.target,
          version: 1,
        });
        expect(
          (yield* backend.results(ids.lead, cycleIds.target)).items.map(
            ({ identifier, stateType, outcome, joinedAfterStart }) => ({
              identifier,
              stateType,
              outcome,
              joinedAfterStart,
            }),
          ),
        ).toEqual([
          {
            identifier: "CYC-1",
            stateType: "started",
            outcome: "notCompleted",
            joinedAfterStart: true,
          },
          {
            identifier: "CYC-2",
            stateType: "unstarted",
            outcome: "notCompleted",
            joinedAfterStart: false,
          },
          {
            identifier: "CYC-3",
            stateType: "completed",
            outcome: "completed",
            joinedAfterStart: false,
          },
        ]);
        expect((yield* backend.detail(ids.lead, cycleIds.target)).progress).toEqual({
          counted: 3,
          completed: 1,
          started: 1,
          toDo: 1,
          canceled: 0,
          carriedOver: 0,
          notCompleted: 2,
          points: { total: 7, completed: 4 },
        });
        expect(cycleAudits(yield* backend.audits())).toEqual(["cycleDeleted", "cycleFinished"]);
        expect(projectAudits(yield* backend.audits())).toEqual(["cycleSettingsUpdated"]);
      }),
    ));

  test("refuses stale versions, non-lead changes, unknown and archived projects", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        yield* backend.changeProject(ids.arc, { archivedAt: new Date() });
        const changed = { ...schedule, lengthWeeks: 2 };
        const notLead = {
          status: 403,
          detail: "Cycle settings require the human project lead or an administrator.",
        };
        yield* refusedWith(notLead)(backend.reconcile(ids.captain, "CYC", changed));
        yield* refusedWith(notLead)(backend.reconcile(ids.editor, "CYC", changed));
        yield* refusedWith({
          status: 409,
          detail: "The project version is stale.",
          currentVersion: 1,
        })(backend.reconcile(ids.lead, "CYC", { ...changed, version: 9 }));
        yield* backend.reconcile(ids.lead, "CYC", changed);
        expect(yield* backend.projectRow(ids.cyc)).toMatchObject({
          version: 2,
          cycleSettings: { lengthWeeks: 2 },
        });
        expect(projectAudits(yield* backend.audits())).toEqual(["cycleSettingsUpdated"]);
        yield* refusedWith({
          status: 409,
          detail: "The project version is stale.",
          currentVersion: 2,
        })(backend.reconcile(ids.lead, "CYC", { ...changed, version: 1 }));
        yield* backend.reconcile(ids.owner, "CYC", { ...changed, version: 2 });
        expect((yield* backend.projectRow(ids.cyc)).version).toBe(2);
        yield* refusedWith({
          status: 409,
          detail: "Unarchive the project before scheduling cycles.",
        })(backend.reconcile(ids.owner, "ARC", schedule));
        yield* refusedWith({ status: 404, detail: "Project not found." })(
          backend.reconcile(ids.owner, id(998), schedule),
        );
        yield* refusedWith({ status: 404, detail: "Cycle not found." })(
          backend.detail(ids.lead, missing),
        );
      }),
    ));

  test("adds only eligible issues in scope and reports each refusal", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* seedEligibility(backend);
        const target = cycleIds.target;
        const added = yield* backend.add(ids.lead, target, [
          "CYC-1",
          "CYC-2",
          "CYC-3",
          "CYC-4",
          "CYC-5",
          "CYC-6",
          "OTH-1",
          "CYC-8",
          "CYC-9",
        ]);
        expect(added.added).toBe(3);
        expect(added.skippedCount).toBe(7);
        expect(
          added.skipped
            .map(({ identifier, reason, fromTrackerId }) => ({
              identifier,
              reason,
              tracker: fromTrackerId === issueId(9) ? "CYC-9" : null,
            }))
            .sort((a, b) => a.identifier.localeCompare(b.identifier)),
        ).toEqual([
          { identifier: "CYC-11", reason: "archived", tracker: "CYC-9" },
          { identifier: "CYC-3", reason: "otherCycle", tracker: null },
          { identifier: "CYC-4", reason: "closed", tracker: null },
          { identifier: "CYC-5", reason: "closed", tracker: null },
          { identifier: "CYC-6", reason: "archived", tracker: null },
          { identifier: "OTH-1", reason: "otherProject", tracker: null },
          { identifier: "OTH-2", reason: "otherProject", tracker: "CYC-9" },
        ]);
        expect(added.cycle.progress).toMatchObject({ counted: 4, toDo: 4 });
        for (const identifier of ["CYC-1", "CYC-2", "CYC-10"])
          expect(yield* backend.issueRow(identifier)).toMatchObject({ cycleId: target });
        expect(yield* backend.issueRow("CYC-3")).toMatchObject({ cycleId: cycleIds.other });
        expect(yield* backend.issueRow("CYC-8")).toMatchObject({ cycleId: target, version: 1 });
        expect(cycleAudits(yield* backend.audits())).toContain("cycleIssuesAdded");

        yield* refusedWith({ status: 400, detail: "Choose each issue once." })(
          backend.add(ids.lead, target, ["CYC-7", "CYC-7"]),
        );
        yield* refusedWith({ status: 404, detail: "Issue not found." })(
          backend.add(ids.lead, target, ["FOR-1"]),
        );
        yield* refusedWith({
          status: 409,
          detail: "Choose a current or upcoming cycle in an active project.",
        })(backend.add(ids.lead, cycleIds.closed, ["CYC-7"]));
        yield* refusedWith({
          status: 409,
          detail: "Choose a current or upcoming cycle in an active project.",
        })(backend.add(ids.owner, cycleIds.arc, ["CYC-7"]));
        yield* refusedWith({ status: 404, detail: "Cycle not found." })(
          backend.add(ids.lead, missing, ["CYC-7"]),
        );
        yield* refusedWith({ status: 404, detail: "Cycle not found." })(
          backend.add(ids.foreign, target, ["CYC-7"]),
        );
        yield* refusedWith({ status: 404, detail: "Cycle not found." })(
          backend.detail(ids.foreign, target),
        );
        expect(yield* backend.issueRow("CYC-7")).toMatchObject({ cycleId: null, version: 1 });
      }),
    ));

  test("keeps closed results frozen while later changes and reruns leave them alone", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* seedRollover(backend);
        yield* backend.reconcile(ids.lead, "CYC");
        const results = yield* backend.resultRows(cycleIds.past);
        const frozen = frozenFields(yield* backend.results(ids.lead, cycleIds.past));
        const detail = yield* backend.detail(ids.lead, cycleIds.past);
        yield* backend.changeIssue("CYC-2", { stateId: ids.states.started });
        expect(yield* backend.resultRows(cycleIds.past)).toEqual(results);
        expect(frozenFields(yield* backend.results(ids.lead, cycleIds.past))).toEqual(frozen);
        expect(yield* backend.detail(ids.lead, cycleIds.past)).toEqual(detail);
        expect((yield* backend.reconcile(ids.lead, "CYC")).changes).toEqual({
          cyclesCreated: 0,
          cyclesRemoved: 0,
          cyclesRedated: 0,
          issuesReleased: 0,
        });
        expect(yield* backend.resultRows(cycleIds.past)).toEqual(results);
        yield* seedIssue(backend, 9, { stateId: ids.states.todo });
        yield* refusedWith({
          status: 409,
          detail: "Choose a current or upcoming cycle in an active project.",
        })(backend.add(ids.lead, cycleIds.past, ["CYC-9"]));
      }),
    ));

  test("pages results and trackers, and refuses a cursor from another listing", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        yield* backend.seedCycle({
          id: cycleIds.closed,
          projectId: ids.cyc,
          number: 1,
          state: "closed",
          startDate: day(-14),
          endDate: day(-8),
          finishedAt: midnight(-8),
        });
        yield* seedIssue(backend, 31, { stateId: ids.states.started, type: "tracker" });
        yield* seedIssue(backend, 32, { stateId: ids.states.started, type: "tracker" });
        yield* seedIssue(backend, 21, { stateId: ids.states.completed, parentId: issueId(31) });
        yield* seedIssue(backend, 22, { stateId: ids.states.todo, parentId: issueId(32) });
        yield* seedIssue(backend, 23, { stateId: ids.states.completed, parentId: issueId(31) });
        yield* seedIssue(backend, 24, { stateId: ids.states.canceled });
        const frozen: [number, ResultSeed["stateType"], ResultSeed["outcome"]][] = [
          [21, "completed", "completed"],
          [22, "unstarted", "notCompleted"],
          [23, "completed", "completed"],
          [24, "canceled", "canceled"],
        ];
        for (const [n, stateType, outcome] of frozen)
          yield* backend.seedResult({
            projectId: ids.cyc,
            cycleId: cycleIds.closed,
            issueId: issueId(n),
            stateType,
            stateName: stateType,
            points: n,
            outcome,
          });

        const expected = ["CYC-21", "CYC-22", "CYC-23", "CYC-24"];
        const first = yield* backend.results(ids.lead, cycleIds.closed, { limit: 3 });
        expect(first.items.map(({ identifier }) => identifier)).toEqual(expected.slice(0, 3));
        expect(first.nextCursor).not.toBeNull();
        const second = yield* backend.results(ids.lead, cycleIds.closed, {
          limit: 3,
          cursor: first.nextCursor!,
        });
        expect(second.items.map(({ identifier }) => identifier)).toEqual(expected.slice(3));
        expect(second.nextCursor).toBeNull();

        const trackerPage = yield* backend.trackers(ids.lead, cycleIds.closed, { limit: 1 });
        expect(trackerPage.items).toEqual([
          expect.objectContaining({ identifier: "CYC-31", inCycle: 2, completedInCycle: 2 }),
        ]);
        expect(trackerPage.nextCursor).not.toBeNull();
        const trackerNext = yield* backend.trackers(ids.lead, cycleIds.closed, {
          limit: 1,
          cursor: trackerPage.nextCursor!,
        });
        expect(trackerNext.items).toEqual([
          expect.objectContaining({ identifier: "CYC-32", inCycle: 1, completedInCycle: 0 }),
        ]);
        yield* refusedWith({ status: 400, detail: "The cursor is invalid for these filters." })(
          backend.results(ids.lead, cycleIds.closed, { cursor: trackerPage.nextCursor! }),
        );
      }),
    ));

  test("rolls back a rollover and an addition together with their audit and activity", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* seedRollover(backend);
        yield* seedIssue(backend, 5, { stateId: ids.states.todo });
        const cycles = yield* backend.cycleRows(ids.cyc);
        const project = yield* backend.projectRow(ids.cyc);
        const audits = yield* backend.audits();
        const issue = yield* backend.issueRow("CYC-1");
        const activity = yield* backend.activity("CYC-1");

        expect(
          yield* Effect.flip(
            backend.reconcileThenFail(ids.lead, "CYC", { ...schedule, enabled: false }),
          ),
        ).toBeInstanceOf(Error);
        expect(yield* backend.projectRow(ids.cyc)).toEqual(project);
        expect(yield* backend.cycleRows(ids.cyc)).toEqual(cycles);
        expect(yield* backend.issueRow("CYC-1")).toEqual(issue);
        expect(yield* backend.audits()).toEqual(audits);
        expect(yield* backend.activity("CYC-1")).toEqual(activity);

        expect(yield* Effect.flip(backend.reconcileThenFail(ids.lead, "CYC"))).toBeInstanceOf(
          Error,
        );
        expect(yield* backend.cycleRows(ids.cyc)).toEqual(cycles);
        expect(yield* backend.audits()).toEqual(audits);

        expect(
          yield* Effect.flip(backend.addThenFail(ids.lead, cycleIds.next, ["CYC-5"])),
        ).toBeInstanceOf(Error);
        expect(yield* backend.issueRow("CYC-5")).toMatchObject({ cycleId: null, version: 1 });
        expect(yield* backend.audits()).toEqual(audits);
        expect(yield* backend.activity("CYC-5")).toEqual([]);

        const rolled = yield* backend.reconcile(ids.lead, "CYC");
        expect(rolled.changes.cyclesCreated).toBe(1);
        expect(yield* backend.issueRow("CYC-1")).toMatchObject({
          cycleId: cycleIds.next,
          version: 2,
        });
      }),
    ));
}

describe("SQLite cycles", () => {
  cases((use) => withSqlite((db) => use(sqliteBackend(db))));

  test("publishes each change once after commit and nothing on rollback", async () => {
    const published: string[] = [];
    await withSqlite((db) =>
      Effect.gen(function* () {
        const backend = sqliteBackend(db, published);
        yield* seedRollover(backend);
        yield* Effect.flip(backend.reconcileThenFail(ids.lead, "CYC"));
        expect(published).toEqual([]);
        yield* backend.reconcile(ids.lead, "CYC");
        const carried = published.map((payload) => JSON.parse(payload));
        expect(carried.map(({ identifier }) => identifier).sort()).toEqual(["CYC-1", "CYC-4"]);
        for (const payload of carried)
          expect(payload).toMatchObject({ action: "issueUpdated", version: 2 });
        yield* seedIssue(backend, 5, { stateId: ids.states.todo });
        yield* Effect.flip(backend.addThenFail(ids.lead, cycleIds.next, ["CYC-5"]));
        expect(published).toHaveLength(2);
        yield* backend.add(ids.lead, cycleIds.next, ["CYC-5"]);
        expect(published.map((payload) => JSON.parse(payload).identifier).sort()).toEqual([
          "CYC-1",
          "CYC-4",
          "CYC-5",
        ]);
        expect(yield* db.all(sql`PRAGMA foreign_key_check`)).toEqual([]);
      }),
    );
  });
});

describe.skipIf(!testDatabase)("PostgreSQL cycles", () => {
  cases(async (use) => {
    const database = await isolatedDatabase("cycles_store");
    try {
      await Effect.runPromise(
        Effect.flatMap(Database, (db) => use(postgresBackend(db))).pipe(
          Effect.provide(databaseLayer(database.url)),
        ),
      );
    } finally {
      await database.drop();
    }
  });
});

function cycleAudits(rows: readonly AuditView[]) {
  return rows
    .filter(({ entityType }) => entityType === "IssueCycle")
    .map(({ action }) => action)
    .sort();
}

/** The fields a closed cycle's results freeze, which the live issue DTO beside them does not. */
function frozenFields(page: Page<ResultItem>) {
  return page.items.map(
    ({ identifier, stateType, stateName, points, outcome, joinedAfterStart }) => ({
      identifier,
      stateType,
      stateName,
      points,
      outcome,
      joinedAfterStart,
    }),
  );
}

function projectAudits(rows: readonly AuditView[]) {
  return rows
    .filter(({ entityType }) => entityType === "Project")
    .map(({ action }) => action)
    .sort();
}

function refusedWith(expected: Record<string, unknown>) {
  return (effect: Effect.Effect<unknown, unknown>) =>
    Effect.map(Effect.flip(effect), (error) => {
      expect(error).toMatchObject(expected);
    });
}

/** An issue in the cycles project, identified as CYC-n, unless the fields name another project. */
function seedIssue(backend: Backend, n: number, fields: Partial<IssueSeed>) {
  return backend.seedIssue({
    id: issueId(n),
    projectId: ids.cyc,
    number: n,
    identifier: `CYC-${n}`,
    stateId: ids.states.backlog,
    ...fields,
  });
}

/** An ended current cycle, an open next cycle, and four issues in the current one. */
function seedRollover(backend: Backend) {
  return Effect.gen(function* () {
    yield* backend.setup();
    yield* backend.changeProject(ids.cyc, { lastCycleNumber: 2 });
    yield* backend.seedCycle({
      id: cycleIds.past,
      projectId: ids.cyc,
      number: 1,
      state: "current",
      startDate: day(-14),
      endDate: day(-8),
    });
    yield* backend.seedCycle({
      id: cycleIds.next,
      projectId: ids.cyc,
      number: 2,
      state: "upcoming",
      startDate: day(-1),
      endDate: day(5),
    });
    yield* seedIssue(backend, 1, {
      stateId: ids.states.started,
      estimate: 3,
      cycleId: cycleIds.past,
    });
    yield* seedIssue(backend, 2, {
      stateId: ids.states.completed,
      estimate: 5,
      cycleId: cycleIds.past,
    });
    yield* seedIssue(backend, 3, {
      stateId: ids.states.canceled,
      estimate: 8,
      cycleId: cycleIds.past,
    });
    yield* seedIssue(backend, 4, {
      stateId: ids.states.todo,
      estimate: 2,
      cycleId: cycleIds.past,
    });
  });
}

/** A started cycle with two open issues, one joined after its start, and a finished one. */
function seedCurrentCycle(backend: Backend) {
  return Effect.gen(function* () {
    yield* backend.setup();
    yield* backend.changeProject(ids.cyc, { lastCycleNumber: 2 });
    yield* backend.seedCycle({
      id: cycleIds.target,
      projectId: ids.cyc,
      number: 1,
      state: "current",
      startDate: day(-3),
      endDate: day(4),
    });
    yield* backend.seedCycle({
      id: cycleIds.next,
      projectId: ids.cyc,
      number: 2,
      state: "upcoming",
      startDate: day(5),
      endDate: day(11),
    });
    yield* seedIssue(backend, 1, {
      stateId: ids.states.started,
      estimate: 2,
      cycleId: cycleIds.target,
      cycleJoinedAt: midnight(-1),
    });
    yield* seedIssue(backend, 2, {
      stateId: ids.states.todo,
      estimate: 1,
      cycleId: cycleIds.target,
    });
    yield* seedIssue(backend, 3, {
      stateId: ids.states.completed,
      estimate: 4,
      cycleId: cycleIds.target,
    });
  });
}

/** Cases for adding issues across cycles, projects and trackers, with each refusal reason. */
function seedEligibility(backend: Backend) {
  return Effect.gen(function* () {
    yield* backend.setup();
    yield* backend.seedCycle({
      id: cycleIds.closed,
      projectId: ids.cyc,
      number: 1,
      state: "closed",
      startDate: day(-14),
      endDate: day(-8),
      finishedAt: midnight(-8),
    });
    yield* backend.seedCycle({
      id: cycleIds.target,
      projectId: ids.cyc,
      number: 2,
      state: "upcoming",
      startDate: day(3),
      endDate: day(9),
    });
    yield* backend.seedCycle({
      id: cycleIds.other,
      projectId: ids.cyc,
      number: 3,
      state: "upcoming",
      startDate: day(10),
      endDate: day(16),
    });
    yield* backend.seedCycle({
      id: cycleIds.arc,
      projectId: ids.arc,
      number: 1,
      state: "upcoming",
      startDate: day(3),
      endDate: day(9),
    });
    yield* backend.changeProject(ids.arc, { archivedAt: new Date() });
    yield* backend.seedIssue({
      id: issueId(40),
      projectId: ids.foreignProject,
      number: 1,
      identifier: "FOR-1",
      stateId: ids.states.foreign,
    });
    yield* backend.seedIssue({
      id: issueId(41),
      projectId: ids.oth,
      number: 1,
      identifier: "OTH-1",
      stateId: ids.states.otherBacklog,
    });
    yield* seedIssue(backend, 1, { stateId: ids.states.todo });
    yield* seedIssue(backend, 2, { stateId: ids.states.todo, cycleId: cycleIds.closed });
    yield* seedIssue(backend, 3, { stateId: ids.states.todo, cycleId: cycleIds.other });
    yield* seedIssue(backend, 4, { stateId: ids.states.completed });
    yield* seedIssue(backend, 5, { stateId: ids.states.canceled });
    yield* seedIssue(backend, 6, { stateId: ids.states.todo, archivedAt: new Date() });
    yield* seedIssue(backend, 7, { stateId: ids.states.todo });
    yield* seedIssue(backend, 8, { stateId: ids.states.todo, cycleId: cycleIds.target });
    yield* seedIssue(backend, 9, { stateId: ids.states.started, type: "tracker" });
    yield* backend.seedIssue({
      id: issueId(42),
      projectId: ids.oth,
      number: 2,
      identifier: "OTH-2",
      stateId: ids.states.otherBacklog,
      parentId: issueId(9),
    });
    yield* seedIssue(backend, 10, { stateId: ids.states.todo, parentId: issueId(9) });
    yield* seedIssue(backend, 11, {
      stateId: ids.states.todo,
      parentId: issueId(9),
      archivedAt: new Date(),
    });
  });
}

function sqliteBackend(db: SqliteDatabase, published: string[] = []): Backend {
  const publish = (payload: string) =>
    Effect.sync(() => {
      published.push(payload);
    });
  const activity = sqliteIssueActivity(db, publish);
  const served = <A>(work: Effect.Effect<A, unknown, SelectedDatabase>) =>
    work.pipe(Effect.provideService(SelectedDatabase, { backend: "sqlite", ...activity }));
  const member = (actor: string) =>
    db
      .select()
      .from(sqlite.users)
      .where(eq(sqlite.users.id, actor))
      .pipe(Effect.map(([row]) => row!));
  const issueByIdentifier = (identifier: string) =>
    db
      .select()
      .from(sqlite.issues)
      .where(eq(sqlite.issues.identifier, identifier))
      .pipe(Effect.map(([row]) => row!));
  return {
    setup: () =>
      Effect.gen(function* () {
        yield* db.insert(sqlite.organisations).values([
          { id: ids.org, provider: "dev", externalId: "cycles-store" },
          { id: ids.foreignOrg, provider: "dev", externalId: "cycles-store-foreign" },
        ]);
        yield* db.insert(sqlite.users).values([
          {
            id: ids.owner,
            organisationId: ids.org,
            subject: "owner",
            displayName: "Owner",
            role: "admin",
          },
          { id: ids.lead, organisationId: ids.org, subject: "lead", displayName: "Lead" },
          { id: ids.editor, organisationId: ids.org, subject: "editor", displayName: "Editor" },
          {
            id: ids.captain,
            organisationId: ids.org,
            subject: "captain",
            ...agentNameValues({ name: "Pioneer" }),
            agentRank: "captain",
            agentFleet: "alpha",
            agentModel: "example-model",
            agentIrcNick: "Pioneer",
            username: "Pioneer",
            registeredById: ids.owner,
          },
          {
            id: ids.foreign,
            organisationId: ids.foreignOrg,
            subject: "foreign",
            displayName: "Foreign",
          },
        ]);
        yield* db.insert(sqlite.projects).values([
          {
            id: ids.cyc,
            organisationId: ids.org,
            key: "CYC",
            name: "Cycles",
            leadId: ids.lead,
            createdByUserId: ids.owner,
            defaultStateId: ids.states.backlog,
            estimateScale: "linear",
            cycleSettings,
          },
          {
            id: ids.oth,
            organisationId: ids.org,
            key: "OTH",
            name: "Other",
            leadId: ids.owner,
            createdByUserId: ids.owner,
            defaultStateId: ids.states.otherBacklog,
          },
          {
            id: ids.arc,
            organisationId: ids.org,
            key: "ARC",
            name: "Archive",
            leadId: ids.owner,
            createdByUserId: ids.owner,
            defaultStateId: ids.states.archivedBacklog,
          },
          {
            id: ids.foreignProject,
            organisationId: ids.foreignOrg,
            key: "FOR",
            name: "Foreign",
            leadId: ids.foreign,
            createdByUserId: ids.foreign,
            defaultStateId: ids.states.foreign,
          },
        ]);
        yield* db.insert(sqlite.states).values(
          stateRows.map((row) => ({
            ...row,
            organisationId: stateOrg(row.projectId),
            position: 0,
            ...workflowStateNameValues(row),
          })),
        );
      }),
    changeProject: (projectId, changes) =>
      db
        .update(sqlite.projects)
        .set(changes)
        .where(eq(sqlite.projects.id, projectId))
        .pipe(Effect.asVoid),
    seedCycle: (row) =>
      db
        .insert(sqlite.cycles)
        .values({ ...row, organisationId: ids.org })
        .pipe(Effect.asVoid),
    seedIssue: (row) =>
      db
        .insert(sqlite.issues)
        .values({
          ...row,
          organisationId: stateOrg(row.projectId),
          createdById: row.projectId === ids.foreignProject ? ids.foreign : ids.owner,
          ...issueTextValues({ title: row.identifier, summary: "Cycle work" }),
          archivedById: row.archivedAt ? ids.owner : null,
          type: row.type ?? "issue",
        })
        .pipe(Effect.asVoid),
    seedResult: (row) =>
      db
        .insert(sqlite.cycleResults)
        .values({ ...row, organisationId: ids.org, joinedAfterStart: false })
        .pipe(Effect.asVoid),
    changeIssue: (identifier, changes) =>
      db
        .update(sqlite.issues)
        .set(changes)
        .where(eq(sqlite.issues.identifier, identifier))
        .pipe(Effect.asVoid),
    reconcile: (actor, reference, input) =>
      member(actor).pipe(
        Effect.flatMap((row) => reconcileCyclesSqlite(activity, row, reference, input)),
      ),
    reconcileThenFail: (actor, reference, input) =>
      member(actor).pipe(
        Effect.flatMap((row) =>
          activity.withIssueActivity((tx, append) =>
            Effect.andThen(
              reconcileCyclesWith(cyclesSqlite(tx, row, append), reference, input),
              Effect.fail(rolledBack()),
            ),
          ),
        ),
      ),
    add: (actor, cycleId, references) =>
      member(actor).pipe(
        Effect.flatMap((row) => addCycleIssuesSqlite(activity, row, cycleId, references)),
      ),
    addThenFail: (actor, cycleId, references) =>
      member(actor).pipe(
        Effect.flatMap((row) =>
          activity.withIssueActivity((tx, append) =>
            Effect.andThen(
              addCycleIssuesWith(cyclesSqlite(tx, row, append), cycleId, references),
              Effect.fail(rolledBack()),
            ),
          ),
        ),
      ),
    detail: (actor, cycleId) =>
      member(actor).pipe(Effect.flatMap((row) => served(cycleDetail(row, cycleId)))),
    results: (actor, cycleId, query = {}) =>
      member(actor).pipe(Effect.flatMap((row) => served(listCycleResults(row, cycleId, query)))),
    trackers: (actor, cycleId, query = {}) =>
      member(actor).pipe(Effect.flatMap((row) => served(listCycleTrackers(row, cycleId, query)))),
    projectRow: (projectId) =>
      db
        .select({
          version: sqlite.projects.version,
          lastCycleNumber: sqlite.projects.lastCycleNumber,
          cycleSettings: sqlite.projects.cycleSettings,
        })
        .from(sqlite.projects)
        .where(eq(sqlite.projects.id, projectId))
        .pipe(Effect.map(([row]) => row!)),
    cycleRows: (projectId) =>
      db
        .select({
          id: sqlite.cycles.id,
          number: sqlite.cycles.number,
          state: sqlite.cycles.state,
          startDate: sqlite.cycles.startDate,
          endDate: sqlite.cycles.endDate,
          finishedAt: sqlite.cycles.finishedAt,
          finishedEarly: sqlite.cycles.finishedEarly,
          carriedToNumber: sqlite.cycles.carriedToNumber,
        })
        .from(sqlite.cycles)
        .where(eq(sqlite.cycles.projectId, projectId))
        .orderBy(sqlite.cycles.number),
    issueRow: (identifier) =>
      issueByIdentifier(identifier).pipe(
        Effect.map((row) => ({
          id: row.id,
          cycleId: row.cycleId,
          cycleJoinedAt: row.cycleJoinedAt,
          version: row.version,
        })),
      ),
    resultRows: (cycleId) =>
      db
        .select({
          issueId: sqlite.cycleResults.issueId,
          stateType: sqlite.cycleResults.stateType,
          points: sqlite.cycleResults.points,
          outcome: sqlite.cycleResults.outcome,
          joinedAfterStart: sqlite.cycleResults.joinedAfterStart,
        })
        .from(sqlite.cycleResults)
        .where(eq(sqlite.cycleResults.cycleId, cycleId))
        .orderBy(sqlite.cycleResults.issueId),
    audits: () =>
      db
        .select({ entityType: sqlite.auditLogs.entityType, action: sqlite.auditLogs.action })
        .from(sqlite.auditLogs)
        .orderBy(sqlite.auditLogs.id),
    activity: (identifier) =>
      issueByIdentifier(identifier).pipe(
        Effect.flatMap((row) =>
          db
            .select({ kind: sqlite.issueActivity.kind })
            .from(sqlite.issueActivity)
            .where(eq(sqlite.issueActivity.issueId, row.id))
            .orderBy(sqlite.issueActivity.id),
        ),
        Effect.map((rows) => rows.map(({ kind }) => kind)),
      ),
  };
}

function postgresBackend(db: (typeof Database)["Service"]): Backend {
  const member = (actor: string) =>
    db
      .select()
      .from(postgres.users)
      .where(eq(postgres.users.id, actor))
      .pipe(Effect.map(([row]) => row!));
  const served = <A>(work: Effect.Effect<A, unknown, SelectedDatabase>) =>
    work.pipe(Effect.provideService(SelectedDatabase, { backend: "postgres", db }));
  const issueByIdentifier = (identifier: string) =>
    db
      .select()
      .from(postgres.issues)
      .where(eq(postgres.issues.identifier, identifier))
      .pipe(Effect.map(([row]) => row!));
  return {
    setup: () =>
      Effect.gen(function* () {
        yield* db.insert(postgres.organisations).values([
          { id: ids.org, provider: "dev", externalId: "cycles-store" },
          { id: ids.foreignOrg, provider: "dev", externalId: "cycles-store-foreign" },
        ]);
        yield* db.insert(postgres.users).values([
          {
            id: ids.owner,
            organisationId: ids.org,
            subject: "owner",
            displayName: "Owner",
            role: "admin",
          },
          { id: ids.lead, organisationId: ids.org, subject: "lead", displayName: "Lead" },
          { id: ids.editor, organisationId: ids.org, subject: "editor", displayName: "Editor" },
          {
            id: ids.captain,
            organisationId: ids.org,
            subject: "captain",
            ...agentNameValues({ name: "Pioneer" }),
            agentRank: "captain",
            agentFleet: "alpha",
            agentModel: "example-model",
            agentIrcNick: "Pioneer",
            username: "Pioneer",
            registeredById: ids.owner,
          },
          {
            id: ids.foreign,
            organisationId: ids.foreignOrg,
            subject: "foreign",
            displayName: "Foreign",
          },
        ]);
        yield* db.insert(postgres.projects).values([
          {
            id: ids.cyc,
            organisationId: ids.org,
            key: "CYC",
            name: "Cycles",
            leadId: ids.lead,
            createdByUserId: ids.owner,
            defaultStateId: ids.states.backlog,
            estimateScale: "linear",
            cycleSettings,
          },
          {
            id: ids.oth,
            organisationId: ids.org,
            key: "OTH",
            name: "Other",
            leadId: ids.owner,
            createdByUserId: ids.owner,
            defaultStateId: ids.states.otherBacklog,
          },
          {
            id: ids.arc,
            organisationId: ids.org,
            key: "ARC",
            name: "Archive",
            leadId: ids.owner,
            createdByUserId: ids.owner,
            defaultStateId: ids.states.archivedBacklog,
          },
          {
            id: ids.foreignProject,
            organisationId: ids.foreignOrg,
            key: "FOR",
            name: "Foreign",
            leadId: ids.foreign,
            createdByUserId: ids.foreign,
            defaultStateId: ids.states.foreign,
          },
        ]);
        yield* db.insert(postgres.states).values(
          stateRows.map((row) => ({
            ...row,
            organisationId: stateOrg(row.projectId),
            position: 0,
          })),
        );
      }),
    changeProject: (projectId, changes) =>
      db
        .update(postgres.projects)
        .set(changes)
        .where(eq(postgres.projects.id, projectId))
        .pipe(Effect.asVoid),
    seedCycle: (row) =>
      db
        .insert(postgres.cycles)
        .values({ ...row, organisationId: ids.org })
        .pipe(Effect.asVoid),
    seedIssue: (row) =>
      db
        .insert(postgres.issues)
        .values({
          ...row,
          organisationId: stateOrg(row.projectId),
          createdById: row.projectId === ids.foreignProject ? ids.foreign : ids.owner,
          title: row.identifier,
          summary: "Cycle work",
          archivedById: row.archivedAt ? ids.owner : null,
          type: row.type ?? "issue",
        })
        .pipe(Effect.asVoid),
    seedResult: (row) =>
      db
        .insert(postgres.cycleResults)
        .values({ ...row, organisationId: ids.org, joinedAfterStart: false })
        .pipe(Effect.asVoid),
    changeIssue: (identifier, changes) =>
      db
        .update(postgres.issues)
        .set(changes)
        .where(eq(postgres.issues.identifier, identifier))
        .pipe(Effect.asVoid),
    reconcile: (actor, reference, input) =>
      member(actor).pipe(Effect.flatMap((row) => served(reconcileCycles(row, reference, input)))),
    reconcileThenFail: (actor, reference, input) =>
      member(actor).pipe(
        Effect.flatMap((row) =>
          db.transaction((tx) =>
            Effect.andThen(
              reconcileCyclesWith(cyclesPostgres(tx, row), reference, input),
              Effect.fail(rolledBack()),
            ),
          ),
        ),
      ),
    add: (actor, cycleId, references) =>
      member(actor).pipe(Effect.flatMap((row) => served(addCycleIssues(row, cycleId, references)))),
    addThenFail: (actor, cycleId, references) =>
      member(actor).pipe(
        Effect.flatMap((row) =>
          db.transaction((tx) =>
            Effect.andThen(
              addCycleIssuesWith(cyclesPostgres(tx, row), cycleId, references),
              Effect.fail(rolledBack()),
            ),
          ),
        ),
      ),
    detail: (actor, cycleId) =>
      member(actor).pipe(Effect.flatMap((row) => served(cycleDetail(row, cycleId)))),
    results: (actor, cycleId, query = {}) =>
      member(actor).pipe(Effect.flatMap((row) => served(listCycleResults(row, cycleId, query)))),
    trackers: (actor, cycleId, query = {}) =>
      member(actor).pipe(Effect.flatMap((row) => served(listCycleTrackers(row, cycleId, query)))),
    projectRow: (projectId) =>
      db
        .select({
          version: postgres.projects.version,
          lastCycleNumber: postgres.projects.lastCycleNumber,
          cycleSettings: postgres.projects.cycleSettings,
        })
        .from(postgres.projects)
        .where(eq(postgres.projects.id, projectId))
        .pipe(Effect.map(([row]) => row!)),
    cycleRows: (projectId) =>
      db
        .select({
          id: postgres.cycles.id,
          number: postgres.cycles.number,
          state: postgres.cycles.state,
          startDate: postgres.cycles.startDate,
          endDate: postgres.cycles.endDate,
          finishedAt: postgres.cycles.finishedAt,
          finishedEarly: postgres.cycles.finishedEarly,
          carriedToNumber: postgres.cycles.carriedToNumber,
        })
        .from(postgres.cycles)
        .where(eq(postgres.cycles.projectId, projectId))
        .orderBy(postgres.cycles.number),
    issueRow: (identifier) =>
      issueByIdentifier(identifier).pipe(
        Effect.map((row) => ({
          id: row.id,
          cycleId: row.cycleId,
          cycleJoinedAt: row.cycleJoinedAt,
          version: row.version,
        })),
      ),
    resultRows: (cycleId) =>
      db
        .select({
          issueId: postgres.cycleResults.issueId,
          stateType: postgres.cycleResults.stateType,
          points: postgres.cycleResults.points,
          outcome: postgres.cycleResults.outcome,
          joinedAfterStart: postgres.cycleResults.joinedAfterStart,
        })
        .from(postgres.cycleResults)
        .where(eq(postgres.cycleResults.cycleId, cycleId))
        .orderBy(postgres.cycleResults.issueId),
    audits: () =>
      db
        .select({ entityType: postgres.auditLogs.entityType, action: postgres.auditLogs.action })
        .from(postgres.auditLogs)
        .orderBy(postgres.auditLogs.id),
    activity: (identifier) =>
      issueByIdentifier(identifier).pipe(
        Effect.flatMap((row) =>
          db
            .select({ kind: postgres.issueActivity.kind })
            .from(postgres.issueActivity)
            .where(eq(postgres.issueActivity.issueId, row.id))
            .orderBy(postgres.issueActivity.id),
        ),
        Effect.map((rows) => rows.map(({ kind }) => kind)),
      ),
  };
}
