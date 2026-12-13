import { sql, type SQLWrapper } from "drizzle-orm";
import { sqliteComparisonGlob, sqliteComparisonKey } from "./sqlite-lowercase";

export const postgresLiteralSearch = (q: string) => (column: SQLWrapper) =>
  sql`strpos(lower(${column}), lower(${q})) > 0`;

/** Search a stored comparison key, or an ASCII identifier folded with lower(). */
export const sqliteLiteralSearch = (q: string) => {
  const needle = sqliteComparisonKey(q);
  return (column: SQLWrapper) => sql`instr(${column}, ${needle}) > 0`;
};

/** Search raw SQLite text that has no stored comparison key. */
export const sqliteRawLiteralSearch = (q: string) => {
  const pattern = sqliteComparisonGlob(sqliteComparisonKey(q));
  return (column: SQLWrapper) => sql`${column} glob ${pattern}`;
};
