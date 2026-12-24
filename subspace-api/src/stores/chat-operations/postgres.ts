import type { Database } from "../../db";
import { Effect } from "effect";
import { projectChatAdmissions as table, users } from "../../schema";
import { linksPostgres } from "../chat-links/store";
import { chatActionsPostgres } from "../chat-actions/postgres";
import { postgresRows } from "../fleet-reads/queries";
import { questionStorePostgres } from "../chat-questions/postgres";
import type { Admission } from "./store";
import { mediaWriteOpsPostgres } from "../media-writes/postgres";
import { queries } from "./query";

export function operationsPostgres(tx: (typeof Database)["Service"], org: string) {
  const query = queries(table, users, org);
  return {
    rows: postgresRows(tx),
    media: mediaWriteOpsPostgres(tx),
    links: linksPostgres(tx),
    actions: chatActionsPostgres(tx),
    questions: questionStorePostgres(tx),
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
