import { Database } from "bun:sqlite";
import { Client } from "pg";
import { databaseSelection } from "../../src/db/settings";

export type SeedHistory = {
  issue(id: string, created: string): Promise<void>;
  comment(issue: string, id: string, created: string): Promise<void>;
  close(): Promise<void>;
};

// Public writes own all records and validations. The API has no historical
// import endpoint, so only the timestamps of newly written fixture rows are
// adjusted here, in the database the API's own settings select. Each backend
// also serialises cooperating seed processes until close.
export function seedHistory(env: NodeJS.ProcessEnv, organisation: string): Promise<SeedHistory> {
  const selection = databaseSelection(env);
  return selection.backend === "postgres"
    ? postgresHistory(selection.url, organisation)
    : sqliteHistory(selection.path);
}

async function postgresHistory(connectionString: string, organisation: string) {
  const db = new Client({ connectionString, statement_timeout: 120_000 });
  try {
    await db.connect();
    await db.query("select pg_advisory_lock(hashtext($1))", [`subspace-demo:${organisation}`]);
  } catch (error) {
    await db.end();
    throw error;
  }
  return {
    async issue(id: string, created: string) {
      await db.query(
        `with activity as (
           update issue_activity set created_at = $2
           where issue_id = $1 and kind = 'issue.created'
         )
         update issues set created_at = $2, updated_at = $2, last_activity_at = $2,
           started_at = case when started_at is not null then $2::timestamptz end,
           completed_at = case when completed_at is not null then $2::timestamptz end,
           canceled_at = case when canceled_at is not null then $2::timestamptz end
         where id = $1 and version = 1`,
        [id, created],
      );
    },
    async comment(issue: string, id: string, created: string) {
      await db.query(
        `with stamped_activity as (
           update issue_activity set created_at = $3
           where issue_id = $1 and kind = 'comment.created' and data->>'commentId' = $2
           returning id
         ), stamped_comment as (
           update issue_comments set created_at = $3
           where issue_id = $1 and id::text = $2 and version = 1
         )
         update issues set last_activity_at = greatest($3::timestamptz, (
           select max(entry.created_at) from issue_activity entry
           where entry.issue_id = $1 and entry.id not in (select id from stamped_activity)
         )) where id = $1`,
        [issue, id, created],
      );
    },
    close: () => db.end(),
  };
}

// SQLite stores timestamps as Unix milliseconds. An exclusive transaction on a
// separate lock file stands in for PostgreSQL's advisory lock: the API never
// waits on it, and SQLite releases it if the seed process dies.
async function sqliteHistory(path: string): Promise<SeedHistory> {
  const db = new Database(path, { create: false, strict: true });
  let lock: Database | undefined;
  try {
    db.run("pragma busy_timeout = 120000");
    lock = new Database(`${path}.demo-seed-lock`, { create: true });
    lock.run("pragma busy_timeout = 120000");
    lock.run("begin exclusive");
  } catch (error) {
    lock?.close();
    db.close();
    throw error;
  }
  const held = lock;
  const at = (created: string) => {
    const milliseconds = Date.parse(created);
    if (!Number.isFinite(milliseconds)) throw new Error(`Invalid demo timestamp: ${created}`);
    return milliseconds;
  };
  const stampIssue = db.transaction((issue: string, created: number) => {
    db.query(
      `update issue_activity set created_at = $created
       where issue_id = $issue and kind = 'issue.created'`,
    ).run({ issue, created });
    db.query(
      `update issues set created_at = $created, updated_at = $created, last_activity_at = $created,
         started_at = case when started_at is not null then $created end,
         completed_at = case when completed_at is not null then $created end,
         canceled_at = case when canceled_at is not null then $created end
       where id = $issue and version = 1`,
    ).run({ issue, created });
  });
  const stampComment = db.transaction((issue: string, comment: string, created: number) => {
    db.query(
      `update issue_activity set created_at = $created
       where issue_id = $issue and kind = 'comment.created'
         and json_extract(data, '$.commentId') = $comment`,
    ).run({ issue, comment, created });
    db.query(
      `update issue_comments set created_at = $created
       where issue_id = $issue and id = $comment and version = 1`,
    ).run({ issue, comment, created });
    // Unlike PostgreSQL's snapshot, this reads the activity just stamped, which
    // holds $created and so cannot change the latest time.
    db.query(
      `update issues set last_activity_at = max($created, coalesce((
         select max(created_at) from issue_activity where issue_id = $issue
       ), $created)) where id = $issue`,
    ).run({ issue, created });
  });
  return {
    async issue(id, created) {
      stampIssue.immediate(id, at(created));
    },
    async comment(issue, id, created) {
      stampComment.immediate(issue, id, at(created));
    },
    async close() {
      db.close();
      held.close();
    },
  };
}
