import { Database as SqliteFile } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import pg from "pg";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import type { SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import { lockIssues } from "../src/issues";
import { changeMilestone } from "../src/planning";
import { createMilestone, listMilestones } from "../src/projects";
import * as postgres from "../src/schema";
import {
  sqliteIssueActivity,
  type IssueActivityPublisher,
} from "../src/stores/issue-activity/sqlite";
import type { MilestoneStore } from "../src/stores/milestones/contract";
import {
  changeMilestoneWith,
  type MilestoneCreate,
  type MilestoneListQuery,
  type MilestoneWrite,
} from "../src/stores/milestones/policy";
import { milestonesPostgres } from "../src/stores/milestones/postgres";
import {
  changeMilestoneSqlite,
  createMilestoneSqlite,
  listMilestonesSqlite,
  milestonesSqlite,
} from "../src/stores/milestones/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

type Role = "admin" | "editor" | "foreign";
type Milestone = {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly contentIncluded: boolean;
  readonly sortOrder: number;
  readonly version: number;
  readonly status: "unstarted" | "next" | "overdue" | "done";
  readonly completionSource: "manual" | "issues" | "manualAndIssues" | null;
  readonly issueProgress?: { readonly total: number; readonly done: number } | undefined;
  readonly completedAt: string | null;
  readonly completedBy: { readonly userId: string } | null;
};
type Page = {
  readonly items: readonly Milestone[];
  readonly nextCursor: string | null;
  readonly totalCount: number;
  readonly doneCount: number;
  readonly today: string;
  readonly timeZone: string;
};
type Published = { readonly action: string; readonly unlinked: boolean | null };
type MilestoneSeed = {
  readonly name: string;
  readonly projectId: string;
  readonly sortOrder: number;
  readonly description?: string | null;
  readonly targetDate?: string | null;
  readonly version?: number;
  readonly completedAt?: Date | null;
  readonly completedById?: string | null;
};
type IssueSeed = {
  readonly projectId: string;
  readonly number: number;
  readonly stateId: string;
  readonly milestoneId?: string | null;
  readonly archived?: boolean;
};
type Backend = {
  readonly org: string;
  readonly members: Record<Role, Member>;
  readonly projects: { readonly web: string; readonly archived: string; readonly foreign: string };
  readonly states: {
    readonly open: string;
    readonly done: string;
    readonly canceled: string;
    readonly duplicate: string;
  };
  readonly seedMilestone: (row: MilestoneSeed) => Effect.Effect<string, unknown>;
  readonly seedIssue: (row: IssueSeed) => Effect.Effect<string, unknown>;
  readonly list: (
    member: Member,
    reference: string,
    query?: MilestoneListQuery,
  ) => Effect.Effect<Page, unknown>;
  readonly create: (
    member: Member,
    reference: string,
    input: MilestoneCreate,
  ) => Effect.Effect<Milestone, unknown>;
  readonly change: (
    member: Member,
    reference: string,
    id: string,
    input: MilestoneWrite,
  ) => Effect.Effect<Milestone, unknown>;
  readonly failingChange: (
    member: Member,
    reference: string,
    id: string,
    input: MilestoneWrite,
  ) => Effect.Effect<Milestone, unknown>;
  readonly milestone: (
    id: string,
  ) => Effect.Effect<
    { readonly name: string; readonly sortOrder: number; readonly version: number } | undefined,
    unknown
  >;
  readonly issue: (
    id: string,
  ) => Effect.Effect<{ readonly milestoneId: string | null; readonly version: number }, unknown>;
  readonly activity: (issueId: string) => Effect.Effect<readonly string[], unknown>;
  readonly audits: () => Effect.Effect<readonly string[], unknown>;
  readonly events: (issueId: string) => Effect.Effect<readonly Published[], unknown>;
};

const id = () => crypto.randomUUID();
const future = "2999-12-31";
const sorted = (values: readonly string[]) => [...values].sort();

function fixture() {
  const org = id();
  const foreignOrg = id();
  const people = { admin: id(), editor: id(), foreign: id() };
  const projects = { web: id(), archived: id(), foreign: id() };
  const states = { open: id(), done: id(), canceled: id(), duplicate: id() };
  return {
    org,
    people,
    projects,
    states,
    organisations: [org, foreignOrg].map((organisationId) => ({
      id: organisationId,
      provider: "dev" as const,
      externalId: `milestones-${organisationId}`,
    })),
    users: [
      {
        id: people.admin,
        organisationId: org,
        subject: `${people.admin}@example.com`,
        displayName: "Ada Admin",
        role: "admin" as const,
      },
      {
        id: people.editor,
        organisationId: org,
        subject: `${people.editor}@example.com`,
        displayName: "Eve Editor",
      },
      {
        id: people.foreign,
        organisationId: foreignOrg,
        subject: `${people.foreign}@example.com`,
        displayName: "Fay Foreign",
        role: "admin" as const,
      },
    ],
    projectRows: [
      {
        id: projects.web,
        organisationId: org,
        key: "WEB",
        name: "Web",
        leadId: people.admin,
        createdByUserId: people.admin,
        defaultStateId: id(),
      },
      {
        id: projects.archived,
        organisationId: org,
        key: "OLD",
        name: "Old",
        leadId: people.admin,
        createdByUserId: people.admin,
        defaultStateId: id(),
        archivedAt: new Date("2026-11-01T00:00:00.000Z"),
        archivedByUserId: people.admin,
      },
      {
        id: projects.foreign,
        organisationId: foreignOrg,
        key: "FOR",
        name: "Foreign",
        leadId: people.foreign,
        createdByUserId: people.foreign,
        defaultStateId: id(),
      },
    ],
    stateRows: [
      { id: states.open, name: "Todo", type: "unstarted" as const, position: 1, isDefault: true },
      { id: states.done, name: "Done", type: "completed" as const, position: 2, isDefault: false },
      {
        id: states.canceled,
        name: "Canceled",
        type: "canceled" as const,
        position: 3,
        isDefault: false,
      },
      {
        id: states.duplicate,
        name: "Duplicate",
        type: "duplicate" as const,
        position: 4,
        isDefault: false,
      },
    ].map((state) => ({ ...state, organisationId: org, projectId: projects.web })),
  };
}

type Fixture = ReturnType<typeof fixture>;

function membersById(rows: readonly Member[], people: Fixture["people"]): Record<Role, Member> {
  const at = (userId: string) => rows.find((row) => row.id === userId)!;
  return { admin: at(people.admin), editor: at(people.editor), foreign: at(people.foreign) };
}

/** Refuses the write after the store has recorded it, so the transaction must roll it back. */
function auditFailure(store: MilestoneStore): MilestoneStore {
  return {
    ...store,
    audit: (member, fields) =>
      Effect.andThen(
        store.audit(member, fields),
        Effect.fail(
          new EffectDrizzleQueryError({
            query: "test audit",
            params: undefined,
            cause: new Error("failed before commit"),
          }),
        ),
      ),
  };
}

function seedSqlite(db: SqliteDatabase) {
  return Effect.gen(function* () {
    const data = fixture();
    yield* db.insert(sqlite.organisations).values(data.organisations);
    const rows = yield* db.insert(sqlite.users).values(data.users).returning();
    yield* db.insert(sqlite.projects).values(data.projectRows);
    yield* db
      .insert(sqlite.states)
      .values(data.stateRows.map((state) => ({ ...state, ...workflowStateNameValues(state) })));
    return { data, members: membersById(rows, data.people) };
  });
}

function seedPostgres(db: (typeof Database)["Service"]) {
  return Effect.gen(function* () {
    const data = fixture();
    yield* db.insert(postgres.organisations).values(data.organisations);
    const rows = yield* db.insert(postgres.users).values(data.users).returning();
    yield* db.insert(postgres.projects).values(data.projectRows);
    yield* db.insert(postgres.states).values(data.stateRows);
    return { data, members: membersById(rows, data.people) };
  });
}

function sqliteBackend(db: SqliteDatabase, path: string) {
  return Effect.gen(function* () {
    const { data, members } = yield* seedSqlite(db);
    const published: (Published & { readonly issueId: string })[] = [];
    // The publisher runs after the transaction commits, so it sees the committed state through a second connection.
    const publish: IssueActivityPublisher = (payload) =>
      Effect.sync(() => {
        const change = JSON.parse(payload) as { issueId: string; action: string };
        const reader = new SqliteFile(path, { readonly: true });
        try {
          const row = reader
            .query<{ milestone_id: string | null }, [string]>(
              "SELECT milestone_id FROM issues WHERE id = ?",
            )
            .get(change.issueId);
          published.push({
            issueId: change.issueId,
            action: change.action,
            unlinked: row ? row.milestone_id === null : null,
          });
        } finally {
          reader.close();
        }
      });
    const activity = sqliteIssueActivity(db, publish);
    return {
      org: data.org,
      members,
      projects: data.projects,
      states: data.states,
      seedMilestone: (row) => {
        const milestoneId = id();
        return db
          .insert(sqlite.milestones)
          .values({
            id: milestoneId,
            organisationId: data.org,
            projectId: row.projectId,
            name: row.name,
            description: row.description ?? null,
            targetDate: row.targetDate ?? null,
            sortOrder: row.sortOrder,
            version: row.version ?? 1,
            completedAt: row.completedAt ?? null,
            completedById: row.completedById ?? null,
          })
          .pipe(Effect.map(() => milestoneId));
      },
      seedIssue: (row) => {
        const issueId = id();
        return db
          .insert(sqlite.issues)
          .values({
            id: issueId,
            organisationId: data.org,
            projectId: row.projectId,
            number: row.number,
            identifier: `WEB-${row.number}`,
            ...issueTextValues({ title: `Issue ${row.number}`, summary: "Example summary" }),
            stateId: row.stateId,
            createdById: data.people.admin,
            milestoneId: row.milestoneId ?? null,
            archivedAt: row.archived ? new Date() : null,
            archivedById: row.archived ? data.people.admin : null,
          })
          .pipe(Effect.map(() => issueId));
      },
      list: (member, reference, query = {}) => listMilestonesSqlite(db, member, reference, query),
      create: (member, reference, input) =>
        createMilestoneSqlite(activity, member, reference, input),
      change: (member, reference, milestoneId, input) =>
        changeMilestoneSqlite(activity, member, reference, milestoneId, input),
      failingChange: (member, reference, milestoneId, input) =>
        activity.withIssueActivity((tx, append) =>
          changeMilestoneWith(
            auditFailure(milestonesSqlite(tx, append)),
            member,
            reference,
            milestoneId,
            input,
          ),
        ),
      milestone: (milestoneId) =>
        db
          .select({
            name: sqlite.milestones.name,
            sortOrder: sqlite.milestones.sortOrder,
            version: sqlite.milestones.version,
          })
          .from(sqlite.milestones)
          .where(eq(sqlite.milestones.id, milestoneId))
          .pipe(Effect.map(([row]) => row)),
      issue: (issueId) =>
        db
          .select({ milestoneId: sqlite.issues.milestoneId, version: sqlite.issues.version })
          .from(sqlite.issues)
          .where(eq(sqlite.issues.id, issueId))
          .pipe(Effect.map(([row]) => row!)),
      activity: (issueId) =>
        db
          .select({ kind: sqlite.issueActivity.kind })
          .from(sqlite.issueActivity)
          .where(eq(sqlite.issueActivity.issueId, issueId))
          .pipe(Effect.map((rows) => sorted(rows.map((row) => row.kind)))),
      audits: () =>
        db
          .select({ action: sqlite.auditLogs.action })
          .from(sqlite.auditLogs)
          .where(
            and(
              eq(sqlite.auditLogs.organisationId, data.org),
              eq(sqlite.auditLogs.entityType, "ProjectMilestone"),
            ),
          )
          .pipe(Effect.map((rows) => sorted(rows.map((row) => row.action)))),
      events: (issueId) =>
        Effect.sync(() =>
          published
            .filter((change) => change.issueId === issueId)
            .map(({ action, unlinked }) => ({ action, unlinked })),
        ),
    } satisfies Backend;
  });
}

type Notice = { readonly issueId: string; readonly action: string };

function postgresBackend(db: (typeof Database)["Service"], notified: Notice[]) {
  return Effect.gen(function* () {
    const { data, members } = yield* seedPostgres(db);
    return {
      org: data.org,
      members,
      projects: data.projects,
      states: data.states,
      seedMilestone: (row) => {
        const milestoneId = id();
        return db
          .insert(postgres.milestones)
          .values({
            id: milestoneId,
            organisationId: data.org,
            projectId: row.projectId,
            name: row.name,
            description: row.description ?? null,
            targetDate: row.targetDate ?? null,
            sortOrder: row.sortOrder,
            version: row.version ?? 1,
            completedAt: row.completedAt ?? null,
            completedById: row.completedById ?? null,
          })
          .pipe(Effect.map(() => milestoneId));
      },
      seedIssue: (row) => {
        const issueId = id();
        return db
          .insert(postgres.issues)
          .values({
            id: issueId,
            organisationId: data.org,
            projectId: row.projectId,
            number: row.number,
            identifier: `WEB-${row.number}`,
            title: `Issue ${row.number}`,
            summary: "Example summary",
            stateId: row.stateId,
            createdById: data.people.admin,
            milestoneId: row.milestoneId ?? null,
            archivedAt: row.archived ? new Date() : null,
            archivedById: row.archived ? data.people.admin : null,
          })
          .pipe(Effect.map(() => issueId));
      },
      list: (member, reference, query = {}) =>
        listMilestones(member, reference, query).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
        ),
      create: (member, reference, input) =>
        createMilestone(member, reference, input).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
        ),
      change: (member, reference, milestoneId, input) =>
        changeMilestone(member, reference, milestoneId, input).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
        ),
      failingChange: (member, reference, milestoneId, input) =>
        db.transaction((tx) =>
          Effect.andThen(
            lockIssues(tx, member),
            changeMilestoneWith(
              auditFailure(milestonesPostgres(tx)),
              member,
              reference,
              milestoneId,
              input,
            ),
          ),
        ),
      milestone: (milestoneId) =>
        db
          .select({
            name: postgres.milestones.name,
            sortOrder: postgres.milestones.sortOrder,
            version: postgres.milestones.version,
          })
          .from(postgres.milestones)
          .where(eq(postgres.milestones.id, milestoneId))
          .pipe(Effect.map(([row]) => row)),
      issue: (issueId) =>
        db
          .select({ milestoneId: postgres.issues.milestoneId, version: postgres.issues.version })
          .from(postgres.issues)
          .where(eq(postgres.issues.id, issueId))
          .pipe(Effect.map(([row]) => row!)),
      activity: (issueId) =>
        db
          .select({ kind: postgres.issueActivity.kind })
          .from(postgres.issueActivity)
          .where(eq(postgres.issueActivity.issueId, issueId))
          .pipe(Effect.map((rows) => sorted(rows.map((row) => row.kind)))),
      audits: () =>
        db
          .select({ action: postgres.auditLogs.action })
          .from(postgres.auditLogs)
          .where(
            and(
              eq(postgres.auditLogs.organisationId, data.org),
              eq(postgres.auditLogs.entityType, "ProjectMilestone"),
            ),
          )
          .pipe(Effect.map((rows) => sorted(rows.map((row) => row.action)))),
      events: (issueId) =>
        // Notifications arrive after the commit that sent them, on a connection of their own.
        Effect.promise(async () => {
          await Bun.sleep(150);
          return notified
            .filter((change) => change.issueId === issueId)
            .map(({ action }) => ({ action, unlinked: null }));
        }),
    } satisfies Backend;
  });
}

/** The milestone cases that both engines must answer the same way. */
function cases(run: (use: (backend: Backend) => Effect.Effect<void, unknown>) => Promise<void>) {
  test("lists grouped progress without canceled, duplicate or archived issues, and marks the next open milestone", () =>
    run((b) =>
      Effect.gen(function* () {
        const { admin, editor } = b.members;
        const web = b.projects.web;
        const launch = yield* b.seedMilestone({
          name: "Launch",
          projectId: web,
          sortOrder: 1,
          targetDate: future,
          description: "Ship it",
        });
        const later = yield* b.seedMilestone({ name: "Later", projectId: web, sortOrder: 2 });
        const old = yield* b.seedMilestone({
          name: "Old launch",
          projectId: b.projects.archived,
          sortOrder: 1,
        });
        yield* b.seedIssue({
          projectId: web,
          number: 1,
          stateId: b.states.done,
          milestoneId: launch,
        });
        yield* b.seedIssue({
          projectId: web,
          number: 2,
          stateId: b.states.open,
          milestoneId: launch,
        });
        yield* b.seedIssue({
          projectId: web,
          number: 3,
          stateId: b.states.canceled,
          milestoneId: launch,
        });
        yield* b.seedIssue({
          projectId: web,
          number: 4,
          stateId: b.states.duplicate,
          milestoneId: launch,
        });
        yield* b.seedIssue({
          projectId: web,
          number: 5,
          stateId: b.states.open,
          milestoneId: launch,
          archived: true,
        });
        yield* b.seedIssue({
          projectId: web,
          number: 6,
          stateId: b.states.open,
          milestoneId: later,
        });
        yield* b.seedIssue({
          projectId: web,
          number: 7,
          stateId: b.states.canceled,
          milestoneId: launch,
        });

        const listed = yield* b.list(admin, "WEB");
        expect(listed.items.map(({ id }) => id)).toEqual([launch, later]);
        expect(listed).toMatchObject({
          totalCount: 2,
          doneCount: 0,
          today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
          timeZone: "UTC",
        });
        expect(yield* b.list(admin, "WEB", { milestoneId: later, limit: 1 })).toMatchObject({
          items: [{ id: later, status: "unstarted" }],
          totalCount: 2,
          doneCount: 0,
          nextCursor: null,
        });
        expect(listed.items[0]).toMatchObject({
          name: "Launch",
          description: "Ship it",
          contentIncluded: true,
          issueProgress: { total: 2, done: 1, canceled: 2, duplicate: 1 },
          status: "next",
          completionSource: null,
          version: 1,
        });
        expect(listed.items[1]).toMatchObject({
          issueProgress: { total: 1, done: 0 },
          status: "unstarted",
        });
        expect((yield* b.list(editor, "WEB", { includeContent: false })).items[0]).toMatchObject({
          description: null,
          contentIncluded: false,
        });
        const archived = yield* b.list(admin, "OLD");
        expect(archived.items).toMatchObject([{ id: old, name: "Old launch" }]);
        expect(archived.items[0]?.issueProgress).toBeUndefined();
      }),
    ));

  test("ranges are inclusive and date pages keep the project totals, next status and tied rows", () =>
    run((b) =>
      Effect.gen(function* () {
        const { admin } = b.members;
        const projectId = b.projects.web;
        const first = yield* b.seedMilestone({ projectId, name: "Manual first", sortOrder: 1 });
        const later = yield* b.seedMilestone({
          projectId,
          name: "Late",
          sortOrder: 2,
          targetDate: future,
        });
        const from = "2999-01-01";
        const a = yield* b.seedMilestone({ projectId, name: "A", sortOrder: 3, targetDate: from });
        const bId = yield* b.seedMilestone({
          projectId,
          name: "B",
          sortOrder: 4,
          targetDate: from,
        });
        const last = yield* b.seedMilestone({
          projectId,
          name: "Manual last",
          sortOrder: 5,
          completedAt: new Date(),
        });
        const range = { sort: "date", from, through: future } as const;
        const dated = yield* b.list(admin, "WEB", range);
        expect(dated).toMatchObject({ totalCount: 5, doneCount: 1 });
        const tied = [a, bId].sort();
        expect(dated.items.map(({ id }) => id)).toEqual([...tied, later]);
        expect(dated.items.every(({ status }) => status === "unstarted")).toBe(true);
        const manual = yield* b.list(admin, "WEB", { from, through: future });
        expect(manual.items.map(({ id }) => id)).toEqual([later, a, bId]);
        expect((yield* b.list(admin, "WEB", { ...range, milestoneId: first })).items).toEqual([]);
        let cursor: string | undefined;
        const ids: string[] = [];
        do {
          const part = yield* b.list(admin, "WEB", { sort: "date", limit: 1, cursor });
          const row = part.items[0]!;
          ids.push(row.id);
          if (row.id === first) expect(row.status).toBe("next");
          cursor = part.nextCursor ?? undefined;
        } while (cursor && ids.length <= 5);
        expect(ids).toEqual([...tied, later, ...[first, last].sort()]);
        const page = yield* b.list(admin, "WEB", { ...range, limit: 1 });
        for (const query of [
          { from },
          { through: future },
          { from: future, through: from },
          { cursor: page.nextCursor! },
          { ...range, through: from, cursor: page.nextCursor! },
          { ...range, includeContent: false, cursor: page.nextCursor! },
        ]) {
          expect(yield* Effect.flip(b.list(admin, "WEB", query))).toMatchObject({ status: 400 });
        }
      }),
    ));

  test("adds milestones at the end or at a position, renumbering and versioning those it moves", () =>
    run((b) =>
      Effect.gen(function* () {
        const { admin } = b.members;
        yield* b.create(admin, "WEB", { name: "Alpha" });
        yield* b.create(admin, "WEB", { name: "Beta" });
        const gamma = yield* b.create(admin, "WEB", { name: "Gamma", position: 1 });
        expect(gamma).toMatchObject({ name: "Gamma", sortOrder: 1, version: 1 });
        const ordered = (yield* b.list(admin, "WEB")).items;
        expect(ordered.map(({ name, sortOrder, version }) => [name, sortOrder, version])).toEqual([
          ["Gamma", 1, 1],
          ["Alpha", 2, 2],
          ["Beta", 3, 2],
        ]);
        expect(
          yield* Effect.flip(b.create(admin, "WEB", { name: "Late", position: 5 })),
        ).toMatchObject({ status: 400, detail: "Choose a milestone position within the project." });
        const last = yield* b.create(admin, "WEB", { name: "Last", position: 4 });
        expect(last).toMatchObject({ sortOrder: 4, version: 1 });
        expect((yield* b.list(admin, "WEB")).items.map(({ name }) => name)).toEqual([
          "Gamma",
          "Alpha",
          "Beta",
          "Last",
        ]);
        expect(yield* b.audits()).toEqual([
          "milestoneCreated",
          "milestoneCreated",
          "milestoneCreated",
          "milestoneCreated",
        ]);
      }),
    ));

  test("moves a milestone past its neighbour with versions, keeps boundary moves and refuses stale versions", () =>
    run((b) =>
      Effect.gen(function* () {
        const { admin } = b.members;
        const web = b.projects.web;
        const first = yield* b.seedMilestone({ name: "First", projectId: web, sortOrder: 1 });
        const second = yield* b.seedMilestone({ name: "Second", projectId: web, sortOrder: 2 });
        const third = yield* b.seedMilestone({ name: "Third", projectId: web, sortOrder: 3 });

        expect(yield* b.change(admin, "WEB", second, { version: 1, move: "up" })).toMatchObject({
          id: second,
          sortOrder: 1,
          version: 2,
        });
        expect(yield* b.milestone(first)).toEqual({ name: "First", sortOrder: 2, version: 2 });
        expect((yield* b.list(admin, "WEB")).items.map(({ id }) => id)).toEqual([
          second,
          first,
          third,
        ]);
        expect(
          yield* Effect.flip(b.change(admin, "WEB", second, { version: 1, name: "Stale" })),
        ).toMatchObject({ status: 409, currentVersion: 2 });

        expect(yield* b.change(admin, "WEB", second, { version: 2, move: "up" })).toMatchObject({
          sortOrder: 1,
          version: 3,
        });
        expect(yield* b.milestone(first)).toEqual({ name: "First", sortOrder: 2, version: 2 });
        expect(yield* b.change(admin, "WEB", third, { version: 1, move: "down" })).toMatchObject({
          sortOrder: 3,
          version: 2,
        });
        expect(yield* Effect.flip(b.change(admin, "WEB", first, { version: 2 }))).toMatchObject({
          status: 400,
          detail: "Supply a milestone field to update.",
        });
      }),
    ));

  test("completes milestones, reports how they completed and refuses to reopen one whose issues are all done", () =>
    run((b) =>
      Effect.gen(function* () {
        const { admin } = b.members;
        const web = b.projects.web;
        const shipped = yield* b.seedMilestone({ name: "Shipped", projectId: web, sortOrder: 1 });
        yield* b.seedIssue({
          projectId: web,
          number: 1,
          stateId: b.states.done,
          milestoneId: shipped,
        });
        yield* b.seedIssue({
          projectId: web,
          number: 2,
          stateId: b.states.done,
          milestoneId: shipped,
        });
        const manual = yield* b.seedMilestone({ name: "Manual", projectId: web, sortOrder: 2 });
        expect(yield* b.list(admin, "WEB", { milestoneId: manual, limit: 1 })).toMatchObject({
          items: [{ id: manual }],
          totalCount: 2,
          doneCount: 1,
        });

        expect(
          yield* b.change(admin, "WEB", shipped, { version: 1, completed: true }),
        ).toMatchObject({
          status: "done",
          completionSource: "manualAndIssues",
          completedBy: { userId: admin.id },
          issueProgress: { total: 2, done: 2 },
        });
        expect(
          yield* Effect.flip(b.change(admin, "WEB", shipped, { version: 2, completed: false })),
        ).toMatchObject({
          status: 400,
          detail: "Reopen a completed issue before reopening this milestone.",
        });

        expect(
          yield* b.change(admin, "WEB", manual, { version: 1, completed: true }),
        ).toMatchObject({
          status: "done",
          completionSource: "manual",
        });
        expect(
          yield* b.change(admin, "WEB", manual, { version: 2, completed: false }),
        ).toMatchObject({
          completedAt: null,
          completedBy: null,
          completionSource: null,
          version: 3,
        });
      }),
    ));

  test("removes a milestone, unlinks its issues with versions, activity and audit, and leaves other milestones alone", () =>
    run((b) =>
      Effect.gen(function* () {
        const { admin } = b.members;
        const web = b.projects.web;
        const launch = yield* b.seedMilestone({ name: "Launch", projectId: web, sortOrder: 1 });
        const later = yield* b.seedMilestone({ name: "Later", projectId: web, sortOrder: 2 });
        const linked = yield* b.seedIssue({
          projectId: web,
          number: 1,
          stateId: b.states.open,
          milestoneId: launch,
        });
        const other = yield* b.seedIssue({
          projectId: web,
          number: 2,
          stateId: b.states.open,
          milestoneId: later,
        });
        const archived = yield* b.seedIssue({
          projectId: web,
          number: 3,
          stateId: b.states.open,
          milestoneId: launch,
          archived: true,
        });

        expect(
          yield* Effect.flip(b.change(admin, "WEB", launch, { version: 3, remove: true })),
        ).toMatchObject({ status: 409, currentVersion: 1 });
        expect(
          yield* b.change(admin, "WEB", launch, {
            version: 1,
            remove: true,
            move: "down",
            name: "Ignored",
          }),
        ).toMatchObject({
          id: launch,
          name: "Launch",
        });
        expect((yield* b.list(admin, "WEB")).items.map(({ id }) => id)).toEqual([later]);
        expect(yield* b.milestone(later)).toEqual({ name: "Later", sortOrder: 2, version: 1 });
        expect(yield* b.issue(linked)).toEqual({ milestoneId: null, version: 2 });
        expect(yield* b.issue(archived)).toEqual({ milestoneId: null, version: 2 });
        expect(yield* b.issue(other)).toEqual({ milestoneId: later, version: 1 });
        expect(yield* b.activity(linked)).toEqual(["issue.changed"]);
        expect(yield* b.activity(archived)).toEqual(["issue.changed"]);
        expect(yield* b.activity(other)).toEqual([]);
        expect(yield* b.audits()).toEqual(["milestoneDeleted"]);
        expect((yield* b.events(linked)).map(({ action }) => action)).toEqual(["issueUpdated"]);
        expect((yield* b.events(archived)).map(({ action }) => action)).toEqual(["issueUpdated"]);
        expect(yield* b.events(other)).toEqual([]);
      }),
    ));

  test("refuses archived projects, foreign projects and unknown references, and keeps archived lists readable", () =>
    run((b) =>
      Effect.gen(function* () {
        const { admin, foreign } = b.members;
        const archivedMilestone = yield* b.seedMilestone({
          name: "Archived",
          projectId: b.projects.archived,
          sortOrder: 1,
        });
        expect(yield* Effect.flip(b.create(admin, "OLD", { name: "New" }))).toMatchObject({
          status: 409,
          detail: "Unarchive the project before adding milestones.",
        });
        expect(
          yield* Effect.flip(
            b.change(admin, "OLD", archivedMilestone, { version: 1, name: "Changed" }),
          ),
        ).toMatchObject({
          status: 409,
          detail: "Unarchive the project before changing its planning records.",
        });
        expect(
          yield* Effect.flip(
            b.change(admin, "OLD", archivedMilestone, { version: 1, remove: true }),
          ),
        ).toMatchObject({ status: 409 });
        expect((yield* b.list(admin, "OLD")).items.map(({ name }) => name)).toEqual(["Archived"]);
        expect(yield* b.milestone(archivedMilestone)).toEqual({
          name: "Archived",
          sortOrder: 1,
          version: 1,
        });

        for (const reference of [b.projects.foreign, "FOR", "NOPE"]) {
          expect(yield* Effect.flip(b.list(admin, reference))).toMatchObject({
            status: 404,
            detail: "Project not found.",
          });
          expect(yield* Effect.flip(b.create(admin, reference, { name: "Other" }))).toMatchObject({
            status: 404,
          });
        }
        expect(yield* Effect.flip(b.list(foreign, "WEB"))).toMatchObject({ status: 404 });
        for (const malformedId of ["", "not-a-uuid"]) {
          expect(
            yield* Effect.flip(b.change(admin, "WEB", malformedId, { version: 1, remove: true })),
          ).toMatchObject({ status: 404, detail: "Milestone not found." });
          expect(
            yield* Effect.flip(b.change(admin, "OLD", malformedId, { version: 1, remove: true })),
          ).toMatchObject({ status: 409 });
          expect(
            yield* Effect.flip(b.change(foreign, "WEB", malformedId, { version: 1, remove: true })),
          ).toMatchObject({ status: 404, detail: "Project not found." });
        }
        expect(
          yield* Effect.flip(
            b.change(foreign, "WEB", archivedMilestone, { version: 1, name: "Other" }),
          ),
        ).toMatchObject({ status: 404 });
        expect(yield* b.audits()).toEqual([]);
      }),
    ));

  test("matches an uppercase milestone filter by UUID value, but changes a milestone only by its exact stored identifier", () =>
    run((b) =>
      Effect.gen(function* () {
        const { admin } = b.members;
        const stored = yield* b.seedMilestone({
          name: "Stored",
          projectId: b.projects.web,
          sortOrder: 1,
        });
        expect(
          (yield* b.list(admin, "WEB", { milestoneId: stored.toUpperCase() })).items.map(
            ({ id }) => id,
          ),
        ).toEqual([stored]);
        expect(
          yield* Effect.flip(
            b.change(admin, "WEB", stored.toUpperCase(), { version: 1, name: "Upper" }),
          ),
        ).toMatchObject({ status: 404, detail: "Milestone not found." });
        expect(
          yield* Effect.flip(
            b.change(admin, "WEB", stored.toUpperCase(), { version: 1, remove: true }),
          ),
        ).toMatchObject({ status: 404, detail: "Milestone not found." });
        expect(
          yield* Effect.flip(b.change(admin, "WEB", id(), { version: 1, name: "Missing" })),
        ).toMatchObject({ status: 404, detail: "Milestone not found." });
        expect(yield* b.milestone(stored)).toEqual({ name: "Stored", sortOrder: 1, version: 1 });
      }),
    ));

  test("rolls back a removal when its audit write fails, leaving no unlink, activity or event", () =>
    run((b) =>
      Effect.gen(function* () {
        const { admin } = b.members;
        const kept = yield* b.seedMilestone({
          name: "Kept",
          projectId: b.projects.web,
          sortOrder: 1,
        });
        const linked = yield* b.seedIssue({
          projectId: b.projects.web,
          number: 1,
          stateId: b.states.open,
          milestoneId: kept,
        });
        expect(
          yield* Effect.flip(b.failingChange(admin, "WEB", kept, { version: 1, remove: true })),
        ).toBeInstanceOf(EffectDrizzleQueryError);
        expect(yield* b.milestone(kept)).toEqual({ name: "Kept", sortOrder: 1, version: 1 });
        expect(yield* b.issue(linked)).toEqual({ milestoneId: kept, version: 1 });
        expect(yield* b.activity(linked)).toEqual([]);
        expect(yield* b.audits()).toEqual([]);
        expect(yield* b.events(linked)).toEqual([]);
      }),
    ));
}

describe("SQLite project milestones", () => {
  cases((use) => withSqlite((db, path) => Effect.flatMap(sqliteBackend(db, path), use)));

  test("publishes unlinked issue changes only after the removal commits", () =>
    withSqlite((db, path) =>
      Effect.gen(function* () {
        const b = yield* sqliteBackend(db, path);
        const launch = yield* b.seedMilestone({
          name: "Launch",
          projectId: b.projects.web,
          sortOrder: 1,
        });
        const linked = yield* b.seedIssue({
          projectId: b.projects.web,
          number: 1,
          stateId: b.states.open,
          milestoneId: launch,
        });
        yield* b.change(b.members.admin, "WEB", launch, { version: 1, remove: true });
        expect(yield* b.events(linked)).toEqual([{ action: "issueUpdated", unlinked: true }]);
      }),
    ));

  test("a change needs the write lock and a list reads the last committed snapshot", () =>
    withSqlite((db, path) =>
      Effect.gen(function* () {
        const b = yield* sqliteBackend(db, path);
        const { admin } = b.members;
        const row = yield* b.seedMilestone({
          name: "Committed",
          projectId: b.projects.web,
          sortOrder: 1,
        });
        const writer = new SqliteFile(path);
        try {
          writer.run("BEGIN IMMEDIATE");
          writer.run("UPDATE project_milestones SET name = 'Uncommitted' WHERE id = ?", [row]);
          yield* db.$client`PRAGMA busy_timeout = 10`;
          const blocked = yield* Effect.flip(
            b.change(admin, "WEB", row, { version: 1, name: "Blocked" }),
          );
          expect(blocked).not.toHaveProperty("status");
          expect((yield* b.list(admin, "WEB")).items).toMatchObject([
            { name: "Committed", version: 1 },
          ]);
        } finally {
          writer.run("ROLLBACK");
          writer.close();
        }
        expect(yield* b.change(admin, "WEB", row, { version: 1, name: "Allowed" })).toMatchObject({
          name: "Allowed",
          version: 2,
        });
      }),
    ));

  test("a rolled-back removal leaves no foreign-key violations", () =>
    withSqlite((db, path) =>
      Effect.gen(function* () {
        const b = yield* sqliteBackend(db, path);
        const kept = yield* b.seedMilestone({
          name: "Kept",
          projectId: b.projects.web,
          sortOrder: 1,
        });
        yield* b.seedIssue({
          projectId: b.projects.web,
          number: 1,
          stateId: b.states.open,
          milestoneId: kept,
        });
        yield* Effect.flip(
          b.failingChange(b.members.admin, "WEB", kept, { version: 1, remove: true }),
        );
        expect(yield* db.$client`PRAGMA foreign_key_check`).toEqual([]);
      }),
    ));
});

/**
 * Holds the organisation row lock that a milestone change takes until `request` waits for it, runs
 * `during`, then releases the lock. Waiters are counted from `observer`, outside any transaction: a
 * transaction keeps one snapshot of pg_stat_activity, so counting from the holder would never see them.
 */
async function lockOrganisationWhile<T>(
  url: string,
  observer: pg.Client,
  organisationId: string,
  request: () => Promise<T>,
  during: () => Promise<unknown>,
) {
  const barrier = new pg.Client({ connectionString: url });
  await barrier.connect();
  try {
    await barrier.query("BEGIN");
    await barrier.query("SELECT id FROM organisations WHERE id = $1 FOR UPDATE", [organisationId]);
    const pending = request();
    pending.catch(() => {});
    for (let attempt = 0; ; attempt++) {
      const { rows } = await observer.query(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
      );
      if (rows[0].n > 0) break;
      if (attempt > 100) throw new Error("No request waited for the organisation lock.");
      await Bun.sleep(25);
    }
    await during();
    await barrier.query("COMMIT");
    return await pending;
  } finally {
    await barrier.end();
  }
}

describe.skipIf(!testDatabase)("PostgreSQL project milestones", () => {
  let database: Awaited<ReturnType<typeof isolatedDatabase>> | undefined;
  let listener: pg.Client | undefined;
  const notified: Notice[] = [];
  beforeAll(async () => {
    database = await isolatedDatabase("milestones_store");
    listener = new pg.Client({ connectionString: database.url });
    await listener.connect();
    await listener.query("LISTEN subspace_issues");
    listener.on("notification", (message) => {
      if (message.channel !== "subspace_issues" || !message.payload) return;
      notified.push(JSON.parse(message.payload) as Notice);
    });
  });
  afterAll(async () => {
    await listener?.end();
    await database?.drop();
  });

  cases((use) =>
    Effect.runPromise(
      Effect.flatMap(Database, (db) => Effect.flatMap(postgresBackend(db, notified), use)).pipe(
        Effect.provide(databaseLayer(database!.url)),
      ),
    ),
  );

  test("a version bump committed while an edit waits for the organisation lock makes the edit stale", async () => {
    const url = database!.url;
    await Effect.runPromise(
      Effect.flatMap(Database, (db) =>
        Effect.gen(function* () {
          const b = yield* postgresBackend(db, notified);
          const row = yield* b.seedMilestone({
            name: "Base",
            projectId: b.projects.web,
            sortOrder: 1,
          });
          const pending = yield* Effect.promise(() =>
            lockOrganisationWhile(
              url,
              database!.client,
              b.org,
              () =>
                Effect.runPromise(
                  Effect.flip(
                    changeMilestone(b.members.admin, "WEB", row, {
                      version: 1,
                      name: "Stale",
                    }).pipe(Effect.provide(databaseLayer(url))),
                  ),
                ),
              () =>
                database!.client.query(
                  "UPDATE project_milestones SET version = 2, name = 'Concurrent' WHERE id = $1",
                  [row],
                ),
            ),
          );
          expect(pending).toMatchObject({ status: 409, currentVersion: 2 });
          expect(yield* b.milestone(row)).toEqual({ name: "Concurrent", sortOrder: 1, version: 2 });
        }),
      ).pipe(Effect.provide(databaseLayer(url))),
    );
  });
});
