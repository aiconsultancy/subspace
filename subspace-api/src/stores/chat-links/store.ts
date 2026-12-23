import { sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { chatLinks } from "./policy";
import { postgresRows, sqliteRows } from "../fleet-reads/queries";
import type { SqliteIssueTransaction } from "../issue-activity/sqlite";
export type { LinkTarget } from "./policy";
export const linksPostgres = (tx: EffectPgDatabase) =>
  chatLinks(postgresRows(tx), sql`'api' = any(k.scopes)`);
export const linksSqlite = (tx: SqliteIssueTransaction) =>
  chatLinks(sqliteRows(tx), sql`exists (select 1 from json_each(k.scopes) where value = 'api')`);
