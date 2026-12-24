import type {
  SqliteIssueTransaction,
  AppendSqliteIssueActivity,
  IssueActivityPublisher,
} from "../issue-activity/sqlite";
import { Effect } from "effect";
import { projectChatAdmissions as table, users } from "../../db/sqlite-schema";
import { linksSqlite } from "../chat-links/store";
import { chatActionsSqlite } from "../chat-actions/sqlite";
import { sqliteRows } from "../fleet-reads/queries";
import { questionStoreSqlite } from "../chat-questions/sqlite";
import type { Admission } from "./store";
import { mediaWriteOpsSqlite } from "../media-writes/sqlite";
import { queries } from "./query";

export function operationsSqlite(
  tx: SqliteIssueTransaction,
  org: string,
  append: AppendSqliteIssueActivity,
  publish: IssueActivityPublisher,
) {
  const query = queries(table, users, org);
  return {
    rows: sqliteRows(tx),
    media: mediaWriteOpsSqlite(tx),
    links: linksSqlite(tx),
    actions: chatActionsSqlite(tx, append, publish),
    questions: questionStoreSqlite(tx),
    member: (id: string) =>
      tx
        .select()
        .from(users)
        .where(query.member(id))
        .pipe(Effect.map(([row]) => row)),
    find: (key: string) =>
      tx
        .select()
        .from(table)
        .where(query.event(key))
        .pipe(Effect.map(([row]) => row)),
    purge: (now: Date) => tx.delete(table).where(query.expired(now)).pipe(Effect.asVoid),
    insert: (row: Admission) => tx.insert(table).values(row).pipe(Effect.asVoid),
    save: (key: string, receipt: string) =>
      tx.update(table).set({ receipt }).where(query.event(key)).pipe(Effect.asVoid),
  };
}
