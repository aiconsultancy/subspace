import { expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import * as SqliteDrizzle from "drizzle-orm/effect-sqlite-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun/SqliteClient";
import { Effect, Layer, Redacted } from "effect";
import { ConnectionError, SqlError, StatementTimeoutError } from "effect/sql/SqlError";
import { databaseLayer } from "../src/db";
import { SelectedDatabase, type SelectedDatabaseValue } from "../src/db/selected";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import { workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import { GithubIntegration } from "../src/github";
import { createIssue, editIssue, getIssue, listIssues } from "../src/issues";
import { mcpTools } from "../src/mcp-tools";
import { handleDb } from "../src/middleware";
import { Storage, storage } from "../src/storage";
import { AuditReader } from "../src/stores/audit/contract";
import { postgresAuditStore } from "../src/stores/audit/postgres";
import { sqliteAuditStore } from "../src/stores/audit/sqlite";
import { FleetReads } from "../src/stores/fleet-reads/queries";
import { Notifications } from "../src/stores/notifications/contract";
import { moveIssue, previewMove } from "../src/moves";
import * as postgres from "../src/schema";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { id, ids, seedPostgres, seedSqlite } from "./issue-write-fixture";
import { withSqlite } from "./local-sqlite";

type ReplyIntervention = (
  afterCommit: Effect.Effect<unknown, SqlError>,
  afterFirstRead?: Effect.Effect<unknown, SqlError>,
) => SelectedDatabaseValue;

const issueInput = {
  projectId: ids.src,
  title: "Work item",
  summary: "A fixture issue.",
  type: "issue" as const,
};

const initialLabel = id(35);
const laterLabel = id(36);
const replyLabels = [
  { id: initialLabel, organisationId: ids.org, name: "Initial", color: "#112233" },
  { id: laterLabel, organisationId: ids.org, name: "Later", color: "#445566" },
];
const duplicateState = {
  id: id(34),
  organisationId: ids.org,
  projectId: ids.src,
  type: "duplicate" as const,
  name: "Duplicate",
  position: 1,
};
const replyTime = new Date("2090-01-01T00:00:00.000Z");

function checkWriteStatements(
  member: Member,
  intervene: ReplyIntervention,
  queries: { sql: string; writing: boolean }[],
  most: { create: number; createChild: number; edit: number },
) {
  return Effect.gen(function* () {
    const observed = Effect.provideService(SelectedDatabase, intervene(Effect.void));
    const writes = {
      create: createIssue(member, issueInput),
      createChild: createIssue(member, { ...issueInput, parentId: ids.root }),
      edit: editIssue(member, "SRC-5", { version: 1, title: "Updated work item" }),
    };
    for (const name of ["create", "createChild", "edit"] as const) {
      queries.length = 0;
      yield* writes[name].pipe(observed);
      const todoReads = queries.filter(({ sql }) => /from "issue_todos"/i.test(sql));
      expect(todoReads.length).toBeGreaterThan(0);
      expect(todoReads.every(({ writing }) => !writing)).toBe(true);
      expect(queries.filter(({ writing }) => writing).length, name).toBeLessThanOrEqual(most[name]);
      // The labels came with the saved row, and a plain issue has no other issue in its reply.
      if (name === "create")
        expect(queries.filter(({ sql }) => /from "issue_labels" inner join/i.test(sql))).toEqual(
          [],
        );
    }
  });
}

function checkCommittedReplies(
  member: Member,
  normal: SelectedDatabaseValue,
  intervene: ReplyIntervention,
  changes: {
    retimeActivity: Effect.Effect<unknown, SqlError>;
    changeParent: Effect.Effect<unknown, SqlError>;
    renameLabel: Effect.Effect<unknown, SqlError>;
  },
) {
  return Effect.gen(function* () {
    const run = Effect.provideService(SelectedDatabase, normal);
    const child = yield* editIssue(member, ids.child, {
      version: 1,
      title: "First edit",
      labelIds: [initialLabel],
      assigneeId: ids.member,
    }).pipe(
      Effect.provideService(
        SelectedDatabase,
        intervene(
          Effect.gen(function* () {
            yield* editIssue(member, ids.child, {
              version: 2,
              title: "Second edit",
              labelIds: [laterLabel],
              assigneeId: null,
              parentId: null,
              relations: { duplicateOf: ids.standalone },
            }).pipe(run, Effect.orDie);
            yield* editIssue(member, ids.root, {
              version: 3,
              title: "Parent at reply start",
              parentId: ids.child,
            }).pipe(run, Effect.orDie);
            yield* changes.retimeActivity;
            yield* changes.renameLabel;
          }),
          changes.changeParent,
        ),
      ),
    );
    expect(child).toMatchObject({
      title: "First edit",
      version: 2,
      state: { type: "backlog" },
      labels: [{ id: initialLabel, name: "Renamed" }],
      assignee: { userId: ids.member },
      parentId: ids.root,
      children: { items: [] },
      duplicateOf: null,
      relations: { items: [] },
      parent: { id: ids.root, title: "Parent at reply start" },
      lastActivityAt: replyTime.toISOString(),
      lastActivity: {
        occurredAt: replyTime.toISOString(),
        data: { relatedIssueIds: [ids.standalone] },
      },
    });
    const stale = yield* Effect.flip(
      editIssue(member, ids.child, { version: child.version, title: "Stale edit" }).pipe(run),
    );
    expect(stale).toMatchObject({ status: 409, currentVersion: 3 });

    const duplicate = yield* editIssue(member, ids.child, {
      version: 3,
      title: "Saved duplicate",
    }).pipe(
      Effect.provideService(
        SelectedDatabase,
        intervene(
          Effect.andThen(
            editIssue(member, ids.child, { version: 4, relations: { duplicateOf: null } }),
            editIssue(member, ids.standalone, {
              version: 1,
              relations: { duplicateOf: ids.child },
            }),
          ).pipe(run, Effect.orDie),
        ),
      ),
    );
    expect(duplicate).toMatchObject({
      title: "Saved duplicate",
      version: 4,
      state: { type: "duplicate" },
      duplicateOf: { id: ids.standalone },
      relations: { items: [{ id: ids.standalone, kind: "duplicateOf" }] },
    });
    expect(yield* getIssue(member, ids.child).pipe(run)).toMatchObject({
      version: 5,
      labels: [{ id: laterLabel }],
      duplicateOf: null,
    });

    const destination = { destinationProjectId: ids.dst, version: 5 };
    const plan = yield* previewMove(member, ids.root, destination).pipe(run);
    const move = yield* moveIssue(member, ids.root, { ...destination, token: plan.token }).pipe(
      Effect.provideService(
        SelectedDatabase,
        intervene(
          editIssue(member, ids.root, {
            version: 6,
            title: "Later destination edit",
            labelIds: [laterLabel],
          }).pipe(run, Effect.orDie),
        ),
      ),
    );
    expect(move.issue).toMatchObject({
      projectId: ids.dst,
      identifier: "DST-5",
      version: 6,
      title: "Parent after reply start",
      labels: [],
    });
  });
}

function checkFailedReplies(
  member: Member,
  normal: SelectedDatabaseValue,
  intervene: ReplyIntervention,
  setActive: (active: boolean) => Effect.Effect<unknown>,
  setAccessMode: (mode: "organisation" | "scoped") => Effect.Effect<unknown>,
) {
  return Effect.gen(function* () {
    const run = Effect.provideService(SelectedDatabase, normal);
    const databaseError = Effect.fail(
      new SqlError({
        reason: new ConnectionError({ cause: new Error("Reply connection failed") }),
      }),
    );
    const timeout = Effect.fail(
      new SqlError({
        reason: new StatementTimeoutError({ cause: new Error("Reply timed out") }),
      }),
    );
    const mcpSupport = Layer.mergeAll(
      Layer.mock(FleetReads, {}),
      Layer.succeed(GithubIntegration, { client: null, secret: Redacted.make("") }),
      Layer.succeed(Storage, storage({ STORAGE_DRIVER: "local", STORAGE_PATH: "/tmp" })),
      Layer.succeed(
        AuditReader,
        normal.backend === "postgres" ? postgresAuditStore(normal.db) : sqliteAuditStore(normal.db),
      ),
      Layer.mock(Notifications, {}),
    );
    const key = crypto.randomUUID();
    const keyedInput = { ...issueInput, title: "Keyed issue" };
    const writes: {
      identifier: string;
      title: string;
      version: number;
      fault: Effect.Effect<never, SqlError>;
      write: Effect.Effect<unknown, unknown, SelectedDatabase>;
    }[] = [
      {
        identifier: "SRC-6",
        title: issueInput.title,
        version: 1,
        fault: databaseError,
        write: createIssue(member, issueInput),
      },
      {
        identifier: "SRC-7",
        title: keyedInput.title,
        version: 1,
        fault: timeout,
        write: createIssue(member, keyedInput, key),
      },
      {
        identifier: "DST-9",
        title: "Committed despite read failure",
        version: 2,
        fault: databaseError,
        write: editIssue(member, ids.blocker, {
          version: 1,
          title: "Committed despite read failure",
        }),
      },
      {
        identifier: "DST-9",
        title: "Committed through MCP",
        version: 3,
        fault: databaseError,
        write: mcpTools.subspace_update_issue
          .call(
            { ...member, source: "mcp" },
            {
              issue: "DST-9",
              changes: { version: 2, title: "Committed through MCP" },
            },
          )
          .pipe(Effect.provide(mcpSupport)),
      },
    ];
    for (const { identifier, title, version, fault, write } of writes) {
      const failed = yield* Effect.flip(
        handleDb(write).pipe(
          Effect.provideService(SelectedDatabase, intervene(Effect.void, fault)),
        ),
      );
      expect(failed).toMatchObject({
        type: "urn:subspace:problem:saved-not-read",
        status: 500,
        detail: `${identifier} was saved, but it could not be read back. Open it instead of sending this again.`,
        savedIssue: identifier,
        currentVersion: version,
      });
      const saved = yield* getIssue(member, identifier).pipe(run);
      expect(saved).toMatchObject({ identifier, title, version });
      if (identifier === "SRC-7") {
        const replay = yield* createIssue(member, keyedInput, key).pipe(run);
        expect(replay).toMatchObject({ id: saved.id, identifier, version });
        const matches = yield* listIssues(member, { q: keyedInput.title }).pipe(run);
        expect(matches.items.map(({ id }) => id)).toEqual([saved.id]);
      }
    }

    const losses = [
      { lose: setActive(false), restore: setActive(true), status: 403 },
      // The member has no initiative or project of their own.
      { lose: setAccessMode("scoped"), restore: setAccessMode("organisation"), status: 404 },
    ];
    for (const { lose, restore, status } of losses) {
      const title = `Edited before a ${status}`;
      const { version } = yield* getIssue(member, ids.standalone).pipe(run);
      const refused = yield* Effect.flip(
        handleDb(editIssue(member, ids.standalone, { version, title })).pipe(
          Effect.provideService(SelectedDatabase, intervene(lose)),
        ),
      );
      expect(refused).toMatchObject({ type: "about:blank", status });
      yield* restore;
      expect(yield* getIssue(member, ids.standalone).pipe(run)).toMatchObject({
        title,
        version: version + 1,
      });
    }
  });
}

test("SQLite keeps the saved fields and reads replies in a separate snapshot", () =>
  withSqlite((connection, path) =>
    Effect.gen(function* () {
      const queries: { sql: string; writing: boolean }[] = [];
      let writing = false;
      const db = yield* SqliteDrizzle.make().pipe(
        Effect.provide(
          SqliteDrizzle.EffectLogger.layerFromDrizzle({
            logQuery: (sql) => queries.push({ sql, writing }),
          }),
        ),
        Effect.provide(SqliteDrizzle.DefaultServices),
        Effect.provideService(SqliteClient, connection.$client),
      );
      yield* seedSqlite(db);
      yield* db.insert(sqlite.labels).values(replyLabels);
      yield* db
        .insert(sqlite.states)
        .values({ ...duplicateState, ...workflowStateNameValues(duplicateState) });
      const other = yield* openSqlite(path);
      const [row] = yield* db.select().from(sqlite.users).where(eq(sqlite.users.id, ids.member));
      const member: Member = { ...row!, source: "rest" };
      const normal = {
        backend: "sqlite",
        ...sqliteIssueActivity(other, () => Effect.void),
      } as const;
      const activity = sqliteIssueActivity(db, () => Effect.void);
      const intervene: ReplyIntervention = (afterCommit, afterFirstRead = Effect.void) => {
        const observed: SqliteDatabase = Object.create(db);
        observed.transaction = (work) =>
          db.transaction((tx) =>
            tx
              .select({ id: sqlite.issues.id })
              .from(sqlite.issues)
              .limit(1)
              .pipe(Effect.orDie, Effect.andThen(afterFirstRead), Effect.andThen(work(tx))),
          );
        return {
          backend: "sqlite",
          ...activity,
          db: observed,
          withIssueActivity: (work) =>
            activity
              .withIssueActivity((tx, append) =>
                Effect.sync(() => {
                  writing = true;
                }).pipe(
                  Effect.andThen(work(tx, append)),
                  Effect.ensuring(
                    Effect.sync(() => {
                      writing = false;
                    }),
                  ),
                ),
              )
              .pipe(Effect.tap(afterCommit.pipe(Effect.orDie))),
        };
      };
      yield* checkWriteStatements(member, intervene, queries, {
        create: 16,
        createChild: 22,
        edit: 17,
      });
      yield* checkCommittedReplies(member, normal, intervene, {
        retimeActivity: other
          .transaction((tx) =>
            Effect.gen(function* () {
              yield* tx
                .update(sqlite.issueActivity)
                .set({ createdAt: replyTime })
                .where(
                  and(
                    eq(sqlite.issueActivity.issueId, ids.child),
                    sql`${sqlite.issueActivity.data}->>'relatedIssueIds' is not null`,
                  ),
                );
              yield* tx
                .update(sqlite.issues)
                .set({ lastActivityAt: replyTime })
                .where(eq(sqlite.issues.id, ids.child));
            }),
          )
          .pipe(Effect.orDie),
        changeParent: other
          .update(sqlite.issues)
          .set({ title: "Parent after reply start", version: 5 })
          .where(eq(sqlite.issues.id, ids.root))
          .pipe(Effect.orDie),
        renameLabel: other
          .update(sqlite.labels)
          .set({ name: "Renamed" })
          .where(eq(sqlite.labels.id, initialLabel))
          .pipe(Effect.orDie),
      });
      yield* checkFailedReplies(
        member,
        normal,
        intervene,
        (active) =>
          other
            .update(sqlite.users)
            .set({ active })
            .where(eq(sqlite.users.id, ids.member))
            .pipe(Effect.orDie),
        (initiativeAccessMode) =>
          other.update(sqlite.organisations).set({ initiativeAccessMode }).pipe(Effect.orDie),
      );
    }),
  ));

test.skipIf(!testDatabase)(
  "PostgreSQL keeps the saved fields and reads replies after releasing the lock",
  async () => {
    const database = await isolatedDatabase("issue_write_reply");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const queries: { sql: string; writing: boolean }[] = [];
          let writing = false;
          const db = yield* PgDrizzle.make().pipe(
            Effect.provide(
              PgDrizzle.EffectLogger.layerFromDrizzle({
                logQuery: (sql) => queries.push({ sql, writing }),
              }),
            ),
            Effect.provide(PgDrizzle.DefaultServices),
          );
          yield* seedPostgres(db);
          yield* db.insert(postgres.labels).values(replyLabels);
          yield* db.insert(postgres.states).values(duplicateState);
          const [row] = yield* db
            .select()
            .from(postgres.users)
            .where(eq(postgres.users.id, ids.member));
          const member: Member = { ...row!, source: "rest" };
          const normal = { backend: "postgres", db } as const;
          const checkLock = Effect.promise(() =>
            database.client.query("select id from organisations where id = $1 for update nowait", [
              ids.org,
            ]),
          );
          const intervene: ReplyIntervention = (afterCommit, afterFirstRead = Effect.void) => {
            const observed: typeof db = Object.create(db);
            observed.transaction = (work, config) =>
              config?.accessMode === "read only"
                ? db.transaction(
                    (tx) =>
                      tx
                        .select({ id: postgres.issues.id })
                        .from(postgres.issues)
                        .limit(1)
                        .pipe(
                          Effect.orDie,
                          Effect.andThen(afterFirstRead),
                          Effect.andThen(work(tx)),
                        ),
                    config,
                  )
                : db
                    .transaction(
                      (tx) =>
                        Effect.sync(() => {
                          writing = true;
                        }).pipe(
                          Effect.andThen(work(tx)),
                          Effect.ensuring(
                            Effect.sync(() => {
                              writing = false;
                            }),
                          ),
                        ),
                      config,
                    )
                    .pipe(Effect.tap(Effect.andThen(checkLock, afterCommit).pipe(Effect.orDie)));
            return { backend: "postgres", db: observed };
          };
          yield* checkWriteStatements(member, intervene, queries, {
            create: 11,
            createChild: 16,
            edit: 13,
          });
          yield* checkCommittedReplies(member, normal, intervene, {
            retimeActivity: db
              .transaction((tx) =>
                Effect.gen(function* () {
                  yield* tx
                    .update(postgres.issueActivity)
                    .set({ createdAt: replyTime })
                    .where(
                      and(
                        eq(postgres.issueActivity.issueId, ids.child),
                        sql`${postgres.issueActivity.data}->>'relatedIssueIds' is not null`,
                      ),
                    );
                  yield* tx
                    .update(postgres.issues)
                    .set({ lastActivityAt: replyTime })
                    .where(eq(postgres.issues.id, ids.child));
                }),
              )
              .pipe(Effect.orDie),
            changeParent: Effect.promise(() =>
              database.client.query("update issues set title = $1, version = 5 where id = $2", [
                "Parent after reply start",
                ids.root,
              ]),
            ),
            renameLabel: db
              .update(postgres.labels)
              .set({ name: "Renamed" })
              .where(eq(postgres.labels.id, initialLabel))
              .pipe(Effect.orDie),
          });
          yield* checkFailedReplies(
            member,
            normal,
            intervene,
            (active) =>
              db
                .update(postgres.users)
                .set({ active })
                .where(eq(postgres.users.id, ids.member))
                .pipe(Effect.orDie),
            (initiativeAccessMode) =>
              db.update(postgres.organisations).set({ initiativeAccessMode }).pipe(Effect.orDie),
          );
        }).pipe(Effect.provide(databaseLayer(database.url, 1))),
      );
    } finally {
      await database.drop();
    }
  },
  60_000,
);
