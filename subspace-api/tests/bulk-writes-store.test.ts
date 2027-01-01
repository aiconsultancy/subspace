import { expect, test } from "bun:test";
import { SqliteClient } from "@effect/sql-sqlite-bun/SqliteClient";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import * as SqliteDrizzle from "drizzle-orm/effect-sqlite-bun";
import { Effect } from "effect";
import { listAudit } from "../src/audit";
import { mintDevToken } from "../src/auth";
import { addCycleIssues } from "../src/cycles";
import { databaseLayer } from "../src/db";
import { SelectedDatabase, type SelectedDatabaseValue } from "../src/db/selected";
import { issueTextValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import { createIssue, editIssue, getIssue, issueTimeline } from "../src/issues";
import { encodeInboxCursor } from "../src/paging";
import * as postgres from "../src/schema";
import { AuditReader, type AuditStore } from "../src/stores/audit/contract";
import { postgresAuditStore } from "../src/stores/audit/postgres";
import { sqliteAuditStore } from "../src/stores/audit/sqlite";
import { issueActivityInput } from "../src/stores/issue-activity/activity";
import { appendPostgresIssueActivity } from "../src/stores/issue-activity/postgres";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { add as addTodos, reorder } from "../src/todos";
import { isolatedDatabase, startApi, testDatabase } from "./entra-stack";
import { id, ids, seedPostgres, seedSqlite } from "./issue-write-fixture";
import { withSqlite } from "./local-sqlite";

const cycle = {
  organisationId: ids.org,
  projectId: ids.src,
  id: id(80),
  number: 2,
  state: "upcoming" as const,
  startDate: "2026-01-05",
  endDate: "2026-01-11",
};
const closedCycle = {
  ...cycle,
  id: id(84),
  state: "closed" as const,
  number: 1,
  startDate: "2025-12-29",
  endDate: "2026-01-04",
  finishedAt: new Date("2026-01-05T00:00:00Z"),
};
const longAgo = new Date("2026-01-01T00:00:00Z");
const batchIssues = Array.from({ length: 68 }, (_, index) => {
  const number = 1000 + index;
  return {
    id: id(number),
    organisationId: ids.org,
    projectId: ids.src,
    stateId: ids.srcBacklog,
    createdById: ids.member,
    number,
    identifier: `SRC-${number}`,
    title: "Work item",
    summary: "A fixture issue.",
    cycleId: index === 0 ? closedCycle.id : null,
    updatedAt: longAgo,
    lastActivityAt: longAgo,
  };
});
const alias = { organisationId: ids.org, identifier: "OLD-2", issueId: ids.child };

function checkWriteStatements(
  member: Member,
  selected: SelectedDatabaseValue,
  statements: string[],
  published: readonly string[] = [],
) {
  return Effect.gen(function* () {
    const run = Effect.fnUntraced(function* <A, E>(effect: Effect.Effect<A, E, SelectedDatabase>) {
      statements.length = 0;
      const result = yield* Effect.provideService(effect, SelectedDatabase, selected);
      return { result, queries: [...statements] };
    });
    const input = {
      projectId: ids.src,
      title: "Work item",
      summary: "A fixture issue.",
      type: "issue" as const,
    };
    const created = yield* run(createIssue(member, input));
    const child = yield* run(createIssue(member, { ...input, parentId: ids.root }));
    const edited = yield* run(
      editIssue(member, child.result.id, {
        version: child.result.version,
        title: "Updated work item",
      }),
    );
    const batchIds = batchIssues.map(({ id }) => id);
    const enrolledIds = [
      ids.child,
      ids.standalone,
      created.result.id,
      child.result.id,
      ...batchIds,
    ];
    const beforeEnrolment = published.length;
    const duplicate = yield* run(
      addCycleIssues(member, cycle.id, [alias.identifier, alias.issueId]).pipe(
        Effect.match({ onFailure: (error) => error, onSuccess: (result) => result }),
      ),
    );
    expect(duplicate.result).toMatchObject({ status: 400, detail: "Choose each issue once." });
    expect(duplicate.queries.filter((sql) => /^(update|insert|delete)\b/i.test(sql))).toEqual([]);
    expect(published).toHaveLength(beforeEnrolment);
    const enrolledFrom = new Date();
    const enrolled = yield* run(
      addCycleIssues(member, cycle.id, [
        "old-2",
        ids.standalone,
        created.result.identifier,
        child.result.id,
        ...batchIds,
      ]),
    );
    const cycleEvents = published.slice(beforeEnrolment);
    const reassigned = yield* run(getIssue(member, batchIssues[0]!.id));
    expect(reassigned.result).toMatchObject({ version: 2, cycleId: cycle.id });
    const added = yield* run(
      addTodos(member, child.result.id, {
        items: ["One", "Two", "Three", "Four"].map((text) => ({ text })),
      }),
    );
    yield* Effect.sleep("5 millis");
    const reorderedFrom = Date.now();
    const reordered = yield* run(
      reorder(
        member,
        child.result.id,
        [0, 3, 2, 1].map((index) => added.result.items[index]!.id),
      ),
    );

    const count = (queries: readonly string[], pattern: RegExp) =>
      queries.filter((sql) => pattern.test(sql)).length;
    // The edit loads the issue and checks its parent once, so older trackers can still recover.
    expect(count(edited.queries, /^select .* from "issues" where/i)).toBe(2);
    expect(enrolled.result.added).toBe(72);
    expect(count(enrolled.queries, /^update "issues"/i)).toBe(1);
    expect(count(enrolled.queries, /^insert into "issue_activity"/i)).toBe(
      selected.backend === "sqlite" ? 2 : 1,
    );
    expect(count(enrolled.queries, /from "issue_identifier_aliases"/i)).toBe(1);
    expect(count(added.queries, /update "issues"/i)).toBe(1);
    expect(count(added.queries, /^insert into "issue_activity"/i)).toBe(1);
    expect(reordered.result.items.map(({ text }) => text)).toEqual(["One", "Four", "Three", "Two"]);
    // The first and the third keep their places, and with them their versions, editors and times.
    const moved = [2, ids.member, true];
    const kept = [1, null, false];
    expect(
      reordered.result.items.map(({ version, updatedBy, updatedAt }) => [
        version,
        updatedBy?.userId ?? null,
        Date.parse(updatedAt) >= reorderedFrom,
      ]),
    ).toEqual([kept, moved, kept, moved]);
    expect(count(reordered.queries, /update "issue_todos"/i)).toBe(2);
    return { enrolledIds, enrolledFrom, cycleEvents };
  });
}

const initiative = id(83);
const hiddenAlias = "OLD-9";

function checkHiddenCycleIssue(
  member: Member,
  selected: SelectedDatabaseValue,
  statements: string[],
  published: readonly string[] = [],
) {
  return Effect.gen(function* () {
    const before = published.length;
    for (const references of [
      ["SRC-1", hiddenAlias],
      [ids.root, "DST-9"],
    ]) {
      statements.length = 0;
      const outcome = yield* addCycleIssues(member, cycle.id, references).pipe(
        Effect.provideService(SelectedDatabase, selected),
        Effect.match({ onFailure: (error) => error, onSuccess: (result) => result }),
      );
      expect(outcome).toMatchObject({ status: 404, detail: "Issue not found." });
      expect(statements.filter((query) => /^(update|insert|delete)\b/i.test(query))).toEqual([]);
      expect(published).toHaveLength(before);
    }
  });
}

const scopedCycleFixture = [
  sql`insert into initiatives (id, organisation_id, owner_id, name)
      values (${initiative}, ${ids.org}, ${ids.member}, 'Source initiative')`,
  sql`update projects set initiative_id = ${initiative} where id = ${ids.src}`,
  sql`update organisations set initiative_access_mode = 'scoped' where id = ${ids.org}`,
  sql`insert into issue_identifier_aliases (organisation_id, identifier, issue_id)
      values (${ids.org}, ${hiddenAlias}, ${ids.blocker})`,
];

function checkEnrolled(
  enrolled: readonly {
    id: string;
    version: number;
    cycleJoinedAt: Date | null;
    updatedAt: Date;
    lastActivityAt: Date;
  }[],
  from: Date,
) {
  expect(enrolled).toHaveLength(72);
  for (const issue of enrolled)
    for (const time of [issue.cycleJoinedAt, issue.updatedAt, issue.lastActivityAt])
      expect(time?.getTime(), issue.id).toBeGreaterThanOrEqual(from.getTime());
  // One issue was edited before. Each goes on from its own version.
  expect(enrolled.map(({ version }) => version).sort()).toEqual([...Array(71).fill(2), 3]);
}

function checkCycleActivity(
  enrolledIds: string[],
  activityRows: readonly {
    id: string;
    issueId: string;
    kind: string;
    data: Record<string, unknown>;
  }[],
  auditRows: readonly {
    id: string;
    entityId: string | null;
    action: string;
    changes: Record<string, unknown>;
  }[],
) {
  const activities = activityRows.filter(({ data }) => data.cycleId === cycle.id);
  expect(activities.map(({ issueId }) => issueId).sort()).toEqual(enrolledIds.toSorted());
  for (const { issueId, kind, data } of activities) {
    expect(kind).toBe("issue.changed");
    expect(data).toMatchObject({
      fields: ["cycleId"],
      previousCycleId: issueId === batchIssues[0]!.id ? closedCycle.id : null,
      cycleId: cycle.id,
    });
  }
  const audits = auditRows.filter(({ changes }) => changes.cycleId === cycle.id);
  expect(
    audits.map(({ id, entityId, action, changes }) => ({ id, entityId, action, changes })),
  ).toEqual(
    activities.map(({ id, issueId, data }) => ({
      id,
      entityId: issueId,
      action: "issueUpdated",
      changes: data,
    })),
  );
  return activities;
}

const batchIssue = ids.standalone;
const singleTodos = [id(81), id(82)];

function addBulkTodos(member: Member, selected: SelectedDatabaseValue, statements: string[]) {
  return Effect.gen(function* () {
    statements.length = 0;
    const added = yield* addTodos(member, batchIssue, {
      items: Array.from({ length: 72 }, (_, index) => ({ text: `To-do ${index + 1}` })),
    }).pipe(Effect.provideService(SelectedDatabase, selected));
    expect(statements.filter((sql) => /^insert into "issue_activity"/i.test(sql))).toHaveLength(
      selected.backend === "sqlite" ? 2 : 1,
    );
    if (selected.backend === "sqlite")
      expect(statements.filter((sql) => /^insert into "audit_logs"/i.test(sql))).toHaveLength(2);
    expect(added.items).toHaveLength(72);
    return added.items.map(({ id }) => id);
  });
}

const singleActivity = (member: Member, todoId: string) =>
  issueActivityInput(member, batchIssue, "item.created", { todoId });

function checkActivityOrder(
  member: Member,
  selected: SelectedDatabaseValue,
  auditStore: AuditStore,
  todoIds: readonly string[],
) {
  return Effect.gen(function* () {
    const run = Effect.provideService(SelectedDatabase, selected);
    const kind = "item.created";
    const auditFilter = { entityId: batchIssue, action: ["issueTodoAdded"] };
    const timeline = (limit: number, cursor?: string) =>
      issueTimeline(member, batchIssue, { kind, limit, cursor }).pipe(run);
    const audit = (limit: number, cursor?: string) =>
      listAudit(member, { ...auditFilter, limit, cursor }).pipe(
        Effect.provideService(AuditReader, auditStore),
      );

    // The first page ends at SQLite's activity chunk boundary.
    const firstLimit = singleTodos.length + 2;
    const first = yield* timeline(firstLimit);
    const firstAudit = yield* audit(firstLimit);
    expect(first.items).toHaveLength(firstLimit);
    expect(firstAudit.items).toHaveLength(firstLimit);
    expect(first.nextCursor).not.toBeNull();
    expect(firstAudit.nextCursor).not.toBeNull();
    const rest = yield* timeline(100, first.nextCursor ?? undefined);
    const restAudit = yield* audit(100, firstAudit.nextCursor ?? undefined);
    expect(rest.nextCursor).toBeNull();
    expect(restAudit.nextCursor).toBeNull();

    const timelineRows = [...first.items, ...rest.items];
    const auditRows = [...firstAudit.items, ...restAudit.items];
    expect(new Set(timelineRows.map(({ occurredAt }) => occurredAt)).size).toBe(1);
    expect(timelineRows.map(({ id }) => id[14])).toEqual(todoIds.map(() => "7"));
    const newestFirst = todoIds.toReversed();
    expect(timelineRows.map(({ data }) => data.todoId)).toEqual(newestFirst);
    expect(auditRows.map(({ changes }) => changes.todoId)).toEqual(newestFirst);
    expect(auditRows.map(({ id }) => id)).toEqual(timelineRows.map(({ id }) => id));
    expect((yield* getIssue(member, batchIssue).pipe(run)).lastActivity).toMatchObject({
      kind,
      id: timelineRows[0]?.id,
      data: { todoId: newestFirst[0] },
    });

    return timelineRows;
  });
}

type ActivityRow = { id: string; occurredAt: string };
const olderTime = new Date("2026-01-01T00:00:00.000Z");

async function checkLegacyCursors(
  database: { path: string } | { url: string },
  member: Member,
  rows: ActivityRow[],
) {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const token = await mintDevToken(key, member.subject, member.organisationId);
  const api = await startApi(
    "url" in database ? database.url : undefined,
    {
      AUTH_PROVIDERS: "dev",
      ENABLE_DEV_AUTH: "true",
      ...("path" in database && {
        DATABASE_BACKEND: "sqlite",
        SQLITE_DATABASE_PATH: database.path,
      }),
    },
    undefined,
    undefined,
    key,
  );
  try {
    // The last two IDs now have an older timestamp. The old first page splits the newer tie.
    const older = rows
      .slice(-2)
      .toReversed()
      .map(({ id }) => ({ id, occurredAt: olderTime.toISOString() }));
    const tied = rows.slice(0, -2);
    const [anchor, ...tiedRemaining] = tied.toReversed();
    const remaining = [...tiedRemaining, ...older];
    const traversals = [];
    const expected = [];
    const kind = "item.created";
    const action = "issueTodoAdded";
    for (const [path, scope] of [
      [`/issues/${batchIssue}/activity?kind=${kind}`, { timeline: batchIssue, kind }],
      [
        `/audit?entityId=${batchIssue}&action=${action}`,
        { member: member.id, entityId: batchIssue, action: [action] },
      ],
    ] as const) {
      const filter = { org: member.organisationId, ...scope };
      const getPage = async (cursor: string, limit: number) => {
        const response = await api.call(
          `/api/v1${path}&limit=${limit}&cursor=${encodeURIComponent(cursor)}`,
          token,
        );
        const body = await response.json();
        expect(response.status, JSON.stringify(body).slice(0, 300)).toBe(200);
        return body as { items: ActivityRow[]; nextCursor: string | null };
      };
      const cursorAfter = (filter: object, { id, occurredAt }: ActivityRow) =>
        encodeInboxCursor(filter, { id, createdAt: new Date(occurredAt) });
      const first = await getPage(cursorAfter(filter, anchor!), 1);
      const second = await getPage(first.nextCursor!, 1);
      const rest = await getPage(second.nextCursor!, 100);
      traversals.push({
        path,
        firstCursor: first.nextCursor,
        secondCursor: second.nextCursor,
        lastCursor: rest.nextCursor,
        ids: [...first.items, ...second.items, ...rest.items].map(({ id }) => id),
      });
      expected.push({
        path,
        firstCursor: cursorAfter(filter, remaining[0]!),
        secondCursor: cursorAfter(filter, remaining[1]!),
        lastCursor: null,
        ids: remaining.map(({ id }) => id),
      });
    }
    expect(traversals).toEqual(expected);
  } finally {
    await api.close();
  }
}

test("SQLite batches issue writes and preserves timeline and audit order", () =>
  withSqlite((connection, path) =>
    Effect.gen(function* () {
      const statements: string[] = [];
      const db = yield* SqliteDrizzle.make().pipe(
        Effect.provide(
          SqliteDrizzle.EffectLogger.layerFromDrizzle({
            logQuery: (sql) => statements.push(sql),
          }),
        ),
        Effect.provide(SqliteDrizzle.DefaultServices),
        Effect.provideService(SqliteClient, connection.$client),
      );
      yield* seedSqlite(db);
      yield* db.insert(sqlite.cycles).values([closedCycle, cycle]);
      yield* db
        .insert(sqlite.issues)
        .values(batchIssues.map((row) => ({ ...row, ...issueTextValues(row) })));
      yield* db.insert(sqlite.issueAliases).values(alias);
      const [row] = yield* db.select().from(sqlite.users).where(eq(sqlite.users.id, ids.member));
      const published: string[] = [];
      const activity = sqliteIssueActivity(db, (json) =>
        Effect.sync(() => {
          published.push(json);
        }),
      );
      const member: Member = { ...row!, source: "rest" };
      const selected = { backend: "sqlite", ...activity } as const;
      const { enrolledIds, enrolledFrom, cycleEvents } = yield* checkWriteStatements(
        member,
        selected,
        statements,
        published,
      );
      checkEnrolled(
        yield* db.select().from(sqlite.issues).where(eq(sqlite.issues.cycleId, cycle.id)),
        enrolledFrom,
      );
      const activityRows = yield* db
        .select()
        .from(sqlite.issueActivity)
        .orderBy(asc(sqlite.issueActivity.id));
      const audits = yield* db
        .select()
        .from(sqlite.auditLogs)
        .where(eq(sqlite.auditLogs.entityType, "Issue"))
        .orderBy(asc(sqlite.auditLogs.id));
      const activities = checkCycleActivity(enrolledIds, activityRows, audits);
      expect(cycleEvents.map((json) => JSON.parse(json))).toMatchObject(
        activities.map(({ id, issueId }) => ({ auditId: id, issueId, action: "issueUpdated" })),
      );

      const beforeTodos = published.length;
      const todoIds = yield* addBulkTodos(member, selected, statements);
      const savedTodoAudits = yield* db
        .select({ id: sqlite.auditLogs.id, changes: sqlite.auditLogs.changes })
        .from(sqlite.auditLogs)
        .where(
          and(
            eq(sqlite.auditLogs.action, "issueTodoAdded"),
            eq(sqlite.auditLogs.entityId, batchIssue),
          ),
        )
        .orderBy(asc(sqlite.auditLogs.id));
      expect(savedTodoAudits.map(({ changes }) => changes.todoId)).toEqual(todoIds);
      const liveAuditIds = published.slice(beforeTodos).map((json) => JSON.parse(json).auditId);
      expect(liveAuditIds).toHaveLength(72);
      expect(liveAuditIds).toEqual(savedTodoAudits.map(({ id }) => id));

      yield* activity.withIssueActivity((_tx, append) =>
        Effect.forEach(singleTodos, (todoId) => append(singleActivity(member, todoId)), {
          discard: true,
        }),
      );
      // Make SQLite tie across both chunks and separate appends regardless of clock resolution.
      const time = new Date("2099-01-01T00:00:00.000Z");
      yield* db
        .update(sqlite.issueActivity)
        .set({ createdAt: time })
        .where(eq(sqlite.issueActivity.kind, "item.created"));
      yield* db
        .update(sqlite.auditLogs)
        .set({ occurredAt: time })
        .where(eq(sqlite.auditLogs.action, "issueTodoAdded"));

      const rows = yield* checkActivityOrder(member, selected, sqliteAuditStore(db), [
        ...todoIds,
        ...singleTodos,
      ]);
      const olderIds = rows.slice(-2).map(({ id }) => id);
      yield* db
        .update(sqlite.issueActivity)
        .set({ createdAt: olderTime })
        .where(inArray(sqlite.issueActivity.id, olderIds));
      yield* db
        .update(sqlite.auditLogs)
        .set({ occurredAt: olderTime })
        .where(inArray(sqlite.auditLogs.id, olderIds));
      yield* Effect.promise(() => checkLegacyCursors({ path }, member, rows));
      for (const statement of scopedCycleFixture) yield* db.run(statement);
      yield* checkHiddenCycleIssue(member, selected, statements, published);
    }),
  ));

test.skipIf(!testDatabase)(
  "PostgreSQL batches issue writes and preserves timeline and audit order",
  async () => {
    const database = await isolatedDatabase("issue_write_statements");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const statements: string[] = [];
          const db = yield* PgDrizzle.make().pipe(
            Effect.provide(
              PgDrizzle.EffectLogger.layerFromDrizzle({
                logQuery: (sql) => statements.push(sql),
              }),
            ),
            Effect.provide(PgDrizzle.DefaultServices),
          );
          yield* seedPostgres(db);
          yield* db.insert(postgres.cycles).values([closedCycle, cycle]);
          yield* db.insert(postgres.issues).values(batchIssues);
          yield* db.insert(postgres.issueAliases).values(alias);
          const [row] = yield* db
            .select()
            .from(postgres.users)
            .where(eq(postgres.users.id, ids.member));
          const member: Member = { ...row!, source: "rest" };
          const selected = { backend: "postgres", db } as const;
          const { enrolledIds, enrolledFrom } = yield* checkWriteStatements(
            member,
            selected,
            statements,
          );
          checkEnrolled(
            yield* db.select().from(postgres.issues).where(eq(postgres.issues.cycleId, cycle.id)),
            enrolledFrom,
          );
          const activities = yield* db
            .select()
            .from(postgres.issueActivity)
            .orderBy(asc(postgres.issueActivity.id));
          const audits = yield* db
            .select()
            .from(postgres.auditLogs)
            .where(eq(postgres.auditLogs.entityType, "Issue"))
            .orderBy(asc(postgres.auditLogs.id));
          checkCycleActivity(enrolledIds, activities, audits);

          // PostgreSQL uses the same now() for the batch and separate appends in this transaction.
          const todoIds = yield* db.transaction((tx) =>
            Effect.gen(function* () {
              const added = yield* addBulkTodos(
                member,
                { backend: "postgres", db: tx },
                statements,
              );
              for (const todoId of singleTodos)
                yield* appendPostgresIssueActivity(tx, singleActivity(member, todoId));
              return added;
            }),
          );
          const rows = yield* checkActivityOrder(member, selected, postgresAuditStore(db), [
            ...todoIds,
            ...singleTodos,
          ]);
          const olderIds = rows.slice(-2).map(({ id }) => id);
          yield* db
            .update(postgres.issueActivity)
            .set({ createdAt: olderTime })
            .where(inArray(postgres.issueActivity.id, olderIds));
          yield* db
            .update(postgres.auditLogs)
            .set({ occurredAt: olderTime })
            .where(inArray(postgres.auditLogs.id, olderIds));
          yield* Effect.promise(() => checkLegacyCursors(database, member, rows));
          for (const statement of scopedCycleFixture) yield* db.execute(statement);
          yield* checkHiddenCycleIssue(member, selected, statements);
        }).pipe(Effect.provide(databaseLayer(database.url, 1))),
      );
    } finally {
      await database.drop();
    }
  },
  30_000,
);
