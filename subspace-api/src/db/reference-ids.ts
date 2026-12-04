import { type SQL, type SQLWrapper, sql } from "drizzle-orm";

/** Activity pages can name more references than a single statement has bind parameters. */
export type ReferenceIds = (column: SQLWrapper, ids: readonly string[]) => SQL;

export const postgresReferenceIds: ReferenceIds = (column, ids) =>
  sql`${column} in (select value::uuid from jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`;

export const sqliteReferenceIds: ReferenceIds = (column, ids) =>
  sql`${column} in (select value from json_each(${JSON.stringify(ids)}))`;
