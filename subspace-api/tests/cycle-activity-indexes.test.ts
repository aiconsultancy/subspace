import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { postgresMigrationsFolder } from "../src/db/postgres-migrations";
import { migrateSqlite, sqliteMigrationsFolder } from "../src/db/sqlite-migrations";
import { applyMigrations, isolatedDatabase, testDatabase } from "./entra-stack";

// Each PostgreSQL test creates and migrates a database, which a busy machine does slowly.
setDefaultTimeout(60_000);

const cycle = "issues_organisation_cycle_idx";
const activity = "issue_activity_head_idx";
const duplicate = "issue_activity_organisation_id_issue_id_created_at_index";
const inbox = "issue_notifications_inbox_order_idx";
const unread = "issue_notifications_unread_order_idx";

async function beforeIndexes(
  folder: string,
  run: (prior: string, addIndexes: () => Promise<void>) => Promise<void>,
) {
  const prior = await mkdtemp(join(tmpdir(), "before-indexes-"));
  try {
    const entries = await readdir(folder);
    const first = entries.find((name) => name.endsWith("_cycle_and_activity_indexes"));
    const last = entries.find((name) => name.endsWith("_inbox_order_indexes"));
    if (!first || !last) throw new Error("Missing index migration");
    for (const name of entries.filter((entry) => entry === "legacy" || entry < first))
      await symlink(join(folder, name), join(prior, name), "dir");
    await run(prior, async () => {
      for (const name of entries.filter((entry) => entry >= first && entry <= last))
        await symlink(join(folder, name), join(prior, name), "dir");
    });
  } finally {
    await rm(prior, { recursive: true, force: true });
  }
}

async function seed(
  sqlite: boolean,
  run: (statement: string, values: (string | number | null)[]) => Promise<unknown>,
) {
  const org = crypto.randomUUID();
  const user = crypto.randomUUID();
  const project = crypto.randomUUID();
  const state = crypto.randomUUID();
  const cycleId = crypto.randomUUID();
  const issue = crypto.randomUUID();
  await run("insert into organisations (id,provider,external_id) values ($1,'dev','indexes')", [
    org,
  ]);
  await run(
    "insert into users (id,organisation_id,subject,display_name) values ($1,$2,'owner@example.test','Owner')",
    [user, org],
  );
  await run(
    `insert into projects (id,organisation_id,key,name,lead_id,created_by_user_id,default_state_id)
     values ($1,$2,'NAV','Navigation',$3,$3,$4)`,
    [project, org, user, state],
  );
  await run(
    `insert into workflow_states (id,organisation_id,project_id,name,type,position${sqlite ? ",name_key" : ""})
     values ($1,$2,$3,'Todo','unstarted',1${sqlite ? ",'todo'" : ""})`,
    [state, org, project],
  );
  await run(
    `insert into issue_cycles (id,organisation_id,project_id,number,state,start_date,end_date)
     values ($1,$2,$3,1,'current','2026-01-01','2026-01-14')`,
    [cycleId, org, project],
  );
  await run(
    `insert into issues (id,organisation_id,project_id,number,identifier,state_id,created_by_id,cycle_id,
      title,summary${sqlite ? ",title_key,summary_key" : ""})
     values ($1,$2,$3,1,'NAV-1',$4,$5,$6,'Course','Route'${sqlite ? ",'course','route'" : ""})`,
    [issue, org, project, state, user, cycleId],
  );
  const first = "2026-01-01T12:00:00.123900Z";
  const second = "2026-01-01T12:00:00.123100Z";
  const earlier = "2026-01-01T12:00:00.122900Z";
  for (const [suffix, timestamp, read] of [
    ["3", earlier, false],
    ["2", first, false],
    ["1", second, true],
  ] as const) {
    const id = `00000000-0000-4000-8000-00000000000${suffix}`;
    const time = sqlite ? Date.parse(timestamp) : timestamp;
    await run(
      `insert into issue_activity (id,organisation_id,issue_id,actor_id,kind,data,created_at)
       values ($1,$2,$3,$4,'issue.changed','{}',$5)`,
      [id, org, issue, user, time],
    );
    await run(
      `insert into issue_notifications (id,organisation_id,user_id,issue_id,project_id,change_id,type,title,body,created_at,read_at)
       values ($1,$2,$3,$4,$5,$6,'mentioned','Course','Route',$7,$8)`,
      [id, org, user, issue, project, id, time, read ? time : null],
    );
  }
}

const rows = [
  "select * from issues order by id",
  "select * from issue_activity order by created_at, id",
];
const notifications = "select * from issue_notifications";

test.skipIf(!testDatabase)(
  "PostgreSQL index upgrades preserve populated rows and Inbox order",
  () =>
    beforeIndexes(postgresMigrationsFolder, async (prior, addIndexes) => {
      const { client, url, drop } = await isolatedDatabase("cycle_activity_indexes", false);
      try {
        await applyMigrations(url, prior);
        await seed(false, (statement, values) => client.query(statement, values));
        const snapshot = async (time: string) => {
          const statements = [
            ...rows,
            `${notifications} order by ${time} desc, id`,
            `${notifications} where read_at is null order by ${time} desc, id`,
          ];
          const result = [];
          for (const statement of statements) result.push((await client.query(statement)).rows);
          return result;
        };
        const before = await snapshot("date_trunc('milliseconds', created_at)");
        await addIndexes();
        await applyMigrations(url, prior);
        expect(
          await snapshot(
            "(date_trunc('milliseconds', created_at at time zone 'UTC') at time zone 'UTC')",
          ),
        ).toEqual(before);

        const { rows: definitions } = await client.query<{ indexname: string; indexdef: string }>(
          "select indexname, indexdef from pg_indexes where schemaname = 'public' and indexname = any($1)",
          [[cycle, activity, duplicate, inbox, unread]],
        );
        const indexes = new Map(
          definitions.map(({ indexname, indexdef }) => [indexname, indexdef]),
        );
        expect(indexes.get(cycle)).toEndWith("(organisation_id, cycle_id)");
        expect(indexes.get(activity)).toEndWith("(organisation_id, issue_id, created_at, id)");
        expect(indexes.has(duplicate)).toBe(false);
        expect(indexes.get(inbox)).toContain(" DESC, id)");
        expect(indexes.get(unread)).toContain(" DESC, id) WHERE (read_at IS NULL)");
      } finally {
        await drop();
      }
    }),
);

test("SQLite index upgrades preserve populated rows and Inbox order", () =>
  beforeIndexes(sqliteMigrationsFolder, async (prior, addIndexes) => {
    const path = join(prior, "issues.sqlite");
    const statements = [
      ...rows,
      `${notifications} order by created_at desc, id`,
      `${notifications} where read_at is null order by created_at desc, id`,
    ];
    const snapshot = (db: Database) => statements.map((statement) => db.query(statement).all());
    await Effect.runPromise(migrateSqlite(path, prior));
    const before = await (async () => {
      using db = new Database(path);
      db.run("pragma foreign_keys = on");
      await seed(true, async (statement, values) => db.query(statement).run(...values));
      return snapshot(db);
    })();
    await addIndexes();
    await Effect.runPromise(migrateSqlite(path, prior));
    using db = new Database(path);
    expect(snapshot(db)).toEqual(before);
    expect(db.query("pragma foreign_key_check").all()).toEqual([]);
    const columns = (name: string) =>
      db
        .query<{ name: string; desc: number }, [string]>(
          "select name, desc from pragma_index_xinfo(?) where key = 1 order by seqno",
        )
        .all(name);
    expect(columns(cycle).map(({ name }) => name)).toEqual(["organisation_id", "cycle_id"]);
    expect(columns(activity).map(({ name }) => name)).toEqual([
      "organisation_id",
      "issue_id",
      "created_at",
      "id",
    ]);
    expect(columns(duplicate)).toEqual([]);
    expect(
      db.query("select name from sqlite_schema where sql like '%WHERE%read_at%is null'").all(),
    ).toEqual([{ name: unread }]);
    for (const index of [inbox, unread])
      expect(columns(index)).toEqual([
        { name: "organisation_id", desc: 0 },
        { name: "user_id", desc: 0 },
        { name: "created_at", desc: 1 },
        { name: "id", desc: 0 },
      ]);
  }));
