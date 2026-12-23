import { describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { EditIssue, NewIssue } from "../src/issue-contract";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import { sqliteReadSnapshot } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { IssueFilter } from "../src/issue-filter";
import { createIssue, editIssue, getIssue, listIssues } from "../src/issues";
import type { Member } from "../src/identity";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { cursorAfter } from "../src/paging";
import * as postgres from "../src/schema";
import { issueCursorScope } from "../src/stores/issue-page/cursor";
import { issuePageSqlite } from "../src/stores/issue-page/sqlite";
import { invalidParentSqlite } from "../src/stores/issue-parent/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

function fixture() {
  function tenant(key: string) {
    const organisationId = crypto.randomUUID();
    const ownerId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    const stateId = crypto.randomUUID();
    const member = { organisationId, id: ownerId, subject: "owner", displayName: "Owner" };
    return {
      organisation: { id: organisationId, externalId: organisationId, provider: "dev" as const },
      member,
      project: {
        id: projectId,
        organisationId,
        key,
        name: "Example project",
        leadId: ownerId,
        createdByUserId: ownerId,
        defaultStateId: stateId,
        nextIssueNumber: 5,
      },
      state: {
        id: stateId,
        organisationId,
        projectId,
        name: "Backlog",
        type: "backlog" as const,
        position: 0,
        isDefault: true,
      },
      issue: (number: number, priority: number, createdAt: number, lastActivityAt: number) => ({
        id: `00000000-0000-4000-8000-${(key === "OWN" ? number : number + 100).toString().padStart(12, "0")}`,
        organisationId,
        projectId,
        stateId,
        createdById: ownerId,
        number,
        projectRank: number,
        identifier: `${key}-${number}`,
        title: "Example issue",
        summary: "A sample issue",
        priority,
        createdAt: new Date(Date.UTC(2026, 10, 1, 0, 0, 0, createdAt)),
        lastActivityAt: new Date(Date.UTC(2026, 10, 1, 0, 0, 0, lastActivityAt)),
      }),
    };
  }
  const own = tenant("OWN");
  const foreign = tenant("FOR");
  return {
    owner: own.member,
    organisations: [own.organisation, foreign.organisation],
    members: [own.member, foreign.member],
    projects: [own.project, foreign.project],
    states: [own.state, foreign.state],
    issues: [
      own.issue(1, 0, 1, 20),
      own.issue(2, 2, 2, 10),
      own.issue(3, 2, 2, 10),
      own.issue(4, 1, 1, 30),
      foreign.issue(1, 1, 3, 40),
    ],
    extra: [5, 6, 7].map((number) => own.issue(number, 0, 1, 20)),
  };
}

type Page = { items: { identifier: string }[]; nextCursor: string | null };
type List = (order: IssueFilter["order"], cursor?: string) => Effect.Effect<Page, unknown>;

const expected = {
  manual: ["OWN-1", "OWN-2", "OWN-3", "OWN-4"],
  priority: ["OWN-4", "OWN-2", "OWN-3", "OWN-1"],
  created: ["OWN-2", "OWN-3", "OWN-1", "OWN-4"],
  activity: ["OWN-4", "OWN-1", "OWN-2", "OWN-3"],
} as const;

function verifyPages(list: List) {
  return Effect.gen(function* () {
    for (const order of ["manual", "priority", "created", "activity"] as const) {
      const found: string[] = [];
      let cursor: string | undefined;
      // Four one-row pages; any missed or repeated row fails even if the cursor never advances.
      for (let index = 0; index < 4; index++) {
        const page = yield* list(order, cursor);
        found.push(...page.items.map(({ identifier }) => identifier));
        if (index < 3) expect(page.nextCursor).not.toBeNull();
        else expect(page.nextCursor).toBeNull();
        cursor = page.nextCursor ?? undefined;
      }
      expect(found).toEqual([...expected[order]]);
    }
  });
}

test("REST and MCP require exactly one position", () => {
  for (const options of [{}, { onExcessProperty: "error" }] as const) {
    for (const position of [
      {},
      { at: "first", before: "OWN-2" },
      { before: "OWN-1", after: "OWN-2" },
      { at: "last", after: null },
    ]) {
      expect(
        Schema.decodeUnknownOption(EditIssue, options)({ version: 1, projectPosition: position })
          ._tag,
      ).toBe("None");
      expect(
        Schema.decodeUnknownOption(
          NewIssue,
          options,
        )({
          projectId: crypto.randomUUID(),
          title: "Child",
          summary: "Example",
          subIssuePosition: position,
        })._tag,
      ).toBe("None");
    }
  }
});

function verifyPositions(owner: Member, projectId: string) {
  return Effect.gen(function* () {
    const manual = (parent?: string) =>
      listIssues(owner, { order: "manual", parent }).pipe(
        Effect.map(({ items }) => items.map(({ identifier }) => identifier)),
      );
    const first = yield* listIssues(owner, { order: "manual", limit: 1 });
    for (const order of ["manual", "priority"] as const) {
      // Previous releases encoded the number or the descending creation timestamp.
      const legacy = { org: owner.organisationId, actor: owner.id, order, includeArchived: false };
      const key = order === "manual" ? "000000000001" : "2:9005400000000000";
      const cursor = cursorAfter(legacy, `${key}:${first.items[0]!.id}`);
      expect(yield* Effect.flip(listIssues(owner, { order, cursor }))).toMatchObject({
        status: 400,
      });
    }
    const input = {
      projectId,
      title: "Work",
      summary: "Order test",
      parentId: "OWN-4",
      priority: 2,
    };
    // Initial ranks 1 and 2 have no gap. Compact in the transaction, then resume at the live anchor.
    const a = yield* createIssue(owner, { ...input, projectPosition: { after: "OWN-1" } });
    expect(
      (yield* listIssues(owner, { order: "manual", cursor: first.nextCursor!, limit: 1 })).items[0]!
        .id,
    ).toBe(a.id);
    expect((yield* getIssue(owner, "OWN-1")).version).toBe(1);
    const b = yield* createIssue(owner, {
      ...input,
      subIssuePosition: { before: a.id },
      dueDate: "9999-12-31",
    });
    const c = yield* createIssue(owner, { ...input, dueDate: "1969-12-31" });
    expect(yield* manual()).toEqual([
      "OWN-1",
      a.identifier,
      "OWN-2",
      "OWN-3",
      "OWN-4",
      b.identifier,
      c.identifier,
    ]);
    expect(yield* manual(input.parentId)).toEqual([b.identifier, a.identifier, c.identifier]);
    const priority = { order: "priority", parent: input.parentId, limit: 1 } as const;
    const early = yield* listIssues(owner, priority);
    const later = yield* listIssues(owner, { ...priority, cursor: early.nextCursor! });
    const undated = yield* listIssues(owner, { ...priority, cursor: later.nextCursor! });
    expect([early, later, undated].map((page) => page.items[0]!.id)).toEqual([c.id, b.id, a.id]);
    const changed = yield* editIssue(owner, c.id, {
      version: c.version,
      projectPosition: { at: "last" },
      subIssuePosition: { at: "first" },
    });
    expect((yield* getIssue(owner, input.parentId)).children!.items.map(({ id }) => id)).toEqual([
      c.id,
      b.id,
      a.id,
    ]);
    const page = yield* listIssues(owner, { order: "manual", parent: input.parentId, limit: 1 });
    const moved = yield* editIssue(owner, c.id, { version: changed.version, parentId: "OWN-3" });
    expect(moved.projectRank).toBe(changed.projectRank);
    expect(yield* manual("OWN-3")).toEqual([c.identifier]);
    expect(
      (yield* listIssues(owner, {
        order: "manual",
        parent: input.parentId,
        cursor: page.nextCursor!,
      })).items.map(({ id }) => id),
    ).toEqual([b.id, a.id]);
    expect(
      yield* Effect.flip(
        editIssue(owner, c.id, { version: moved.version, subIssuePosition: { after: b.id } }),
      ),
    ).toMatchObject({ status: 400 });
    const detached = yield* editIssue(owner, c.id, { version: moved.version, parentId: null });
    expect(detached.subIssueRank).toBeNull();
    expect(
      yield* Effect.flip(
        editIssue(owner, c.id, { version: detached.version, subIssuePosition: { at: "first" } }),
      ),
    ).toMatchObject({ status: 400 });
    const place = { before: "OWN-2" };
    const moves = yield* Effect.all(
      [a, b].map((row) =>
        editIssue(owner, row.id, { version: row.version, projectPosition: place }),
      ),
      { concurrency: 2 },
    );
    expect(new Set(moves.map((row) => row.projectRank)).size).toBe(2);
    const ordered = yield* manual();
    expect(ordered.slice(1, 3).sort()).toEqual([a.identifier, b.identifier]);
    expect(
      yield* Effect.flip(editIssue(owner, a.id, { version: a.version, projectPosition: place })),
    ).toMatchObject({ status: 409 });
    return ordered[1]!;
  });
}

test("SQLite issue pages keep stable ties, scope and continuations", () =>
  withSqlite((db) =>
    Effect.gen(function* () {
      const rows = fixture();
      yield* db.insert(sqlite.organisations).values(rows.organisations);
      const [owner] = yield* db.insert(sqlite.users).values(rows.members).returning();
      yield* db.insert(sqlite.projects).values(rows.projects);
      yield* db
        .insert(sqlite.states)
        .values(rows.states.map((state) => ({ ...state, ...workflowStateNameValues(state) })));
      yield* db
        .insert(sqlite.issues)
        .values(rows.issues.map((issue) => ({ ...issue, ...issueTextValues(issue) })));
      const list: List = (order, cursor) =>
        sqliteReadSnapshot(
          db.transaction((tx) =>
            issuePageSqlite(
              tx,
              rows.owner.organisationId,
              undefined,
              issueCursorScope(rows.owner, { order }),
              order,
              1,
              cursor,
            ).pipe(
              Effect.map((page) => ({ ...page, items: page.items.map(({ issue }) => issue) })),
            ),
          ),
        );
      yield* verifyPages(list);
      const first = yield* list("created");
      expect(yield* Effect.flip(list("manual", first.nextCursor!))).toMatchObject({ status: 400 });
      const bad = cursorAfter(issueCursorScope(rows.owner, { order: "created" }), "not-a-position");
      expect(yield* Effect.flip(list("created", bad))).toMatchObject({
        status: 400,
        detail: "The cursor position is invalid.",
      });
      const expectedNext = yield* verifyPositions(owner!, rows.projects[0]!.id).pipe(
        Effect.provideService(SelectedDatabase, {
          backend: "sqlite",
          ...sqliteIssueActivity(db, () => Effect.void),
        }),
      );
      const manual = yield* list("manual");
      yield* db.delete(sqlite.issues).where(eq(sqlite.issues.id, rows.issues[0]!.id));
      expect((yield* list("manual", manual.nextCursor!)).items[0]!.identifier).toBe(expectedNext);
      yield* db.delete(sqlite.issues).where(eq(sqlite.issues.id, rows.issues[1]!.id));
      expect(
        (yield* list("created", first.nextCursor!)).items.map(({ identifier }) => identifier),
      ).toEqual(["OWN-3"]);
    }),
  ));

describe.skipIf(!testDatabase)("PostgreSQL issue pages", () => {
  test("keeps the same ordering through the existing issue list", async () => {
    const database = await isolatedDatabase("issue_pages");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* Database;
          const rows = fixture();
          yield* db.insert(postgres.organisations).values(rows.organisations);
          const [owner] = yield* db.insert(postgres.users).values(rows.members).returning();
          yield* db.insert(postgres.projects).values(rows.projects);
          yield* db.insert(postgres.states).values(rows.states);
          yield* db.insert(postgres.issues).values(rows.issues);
          const list: List = (order, cursor) =>
            listIssues(owner!, { order, cursor, limit: 1 }).pipe(
              Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
            );
          yield* verifyPages(list);
          const expectedNext = yield* verifyPositions(owner!, rows.projects[0]!.id).pipe(
            Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
          );
          const first = yield* list("manual");
          yield* db.delete(postgres.issues).where(eq(postgres.issues.id, rows.issues[0]!.id));
          expect((yield* list("manual", first.nextCursor!)).items[0]!.identifier).toBe(
            expectedNext,
          );
        }).pipe(Effect.provide(databaseLayer(database.url))),
      );
    } finally {
      await database.drop();
    }
  });
});

function parentLinks(rows: ReturnType<typeof fixture>) {
  const [one, two, three, four] = rows.issues;
  const [five, six] = rows.extra;
  return [
    { id: two!.id, parentId: one!.id },
    { id: four!.id, parentId: three!.id },
    { id: five!.id, parentId: six!.id },
    { id: six!.id, parentId: five!.id },
  ];
}

test("SQLite parent candidates exclude a moving issue, its descendants and broken ancestry", () =>
  withSqlite((db) =>
    Effect.gen(function* () {
      const rows = fixture();
      const organisationId = rows.owner.organisationId;
      yield* db.insert(sqlite.organisations).values(rows.organisations);
      yield* db.insert(sqlite.users).values(rows.members);
      yield* db.insert(sqlite.projects).values(rows.projects);
      yield* db
        .insert(sqlite.states)
        .values(rows.states.map((state) => ({ ...state, ...workflowStateNameValues(state) })));
      yield* db
        .insert(sqlite.issues)
        .values(
          [...rows.issues, ...rows.extra].map((issue) => ({ ...issue, ...issueTextValues(issue) })),
        );
      for (const { id, parentId } of parentLinks(rows))
        yield* db.update(sqlite.issues).set({ parentId }).where(eq(sqlite.issues.id, id));
      yield* db
        .update(sqlite.issues)
        .set({ archivedAt: new Date() })
        .where(eq(sqlite.issues.id, rows.issues[2]!.id));
      const candidates = (movingId?: string) =>
        issuePageSqlite(
          db,
          organisationId,
          sql`not ${invalidParentSqlite(organisationId, sqlite.issues.id, movingId)}`,
          issueCursorScope(rows.owner, { order: "manual" }),
          "manual",
        ).pipe(Effect.map(({ items }) => items.map(({ issue }) => issue.identifier)));
      expect(yield* candidates()).toEqual(["OWN-1", "OWN-2", "OWN-7"]);
      expect(yield* candidates(rows.issues[0]!.id)).toEqual(["OWN-7"]);
      const archivedAncestor = rows.issues[3]!.id;
      const blocked = yield* db
        .select({ id: sqlite.issues.id })
        .from(sqlite.issues)
        .where(
          and(
            eq(sqlite.issues.id, archivedAncestor),
            invalidParentSqlite(organisationId, archivedAncestor),
          ),
        );
      expect(blocked).toEqual([{ id: archivedAncestor }]);
    }),
  ));

describe.skipIf(!testDatabase)("PostgreSQL issue parent candidates", () => {
  test("the existing list applies the same ancestry rules", async () => {
    const database = await isolatedDatabase("issue_ancestry");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* Database;
          const rows = fixture();
          yield* db.insert(postgres.organisations).values(rows.organisations);
          const [owner] = yield* db.insert(postgres.users).values(rows.members).returning();
          yield* db.insert(postgres.projects).values(rows.projects);
          yield* db.insert(postgres.states).values(rows.states);
          yield* db.insert(postgres.issues).values([...rows.issues, ...rows.extra]);
          for (const { id, parentId } of parentLinks(rows))
            yield* db.update(postgres.issues).set({ parentId }).where(eq(postgres.issues.id, id));
          yield* db
            .update(postgres.issues)
            .set({ archivedAt: new Date() })
            .where(eq(postgres.issues.id, rows.issues[2]!.id));
          const candidates = (parentFor: string) =>
            listIssues(owner!, { parentFor, order: "manual", includeArchived: true }).pipe(
              Effect.map(({ items }) => items.map(({ identifier }) => identifier)),
            );
          expect(yield* candidates("new")).toEqual(["OWN-1", "OWN-2", "OWN-7"]);
          expect(yield* candidates("OWN-1")).toEqual(["OWN-7"]);
        }).pipe(Effect.provide(databaseLayer(database.url))),
      );
    } finally {
      await database.drop();
    }
  });
});
