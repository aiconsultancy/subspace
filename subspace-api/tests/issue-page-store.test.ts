import { describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import { sqliteReadSnapshot } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { IssueFilter } from "../src/issue-filter";
import { listIssues } from "../src/issues";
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

test("SQLite issue pages keep stable ties, scope and continuations", () =>
  withSqlite((db) =>
    Effect.gen(function* () {
      const rows = fixture();
      yield* db.insert(sqlite.organisations).values(rows.organisations);
      yield* db.insert(sqlite.users).values(rows.members);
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
          yield* verifyPages((order, cursor) =>
            listIssues(owner!, { order, cursor, limit: 1 }).pipe(
              Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
            ),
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
