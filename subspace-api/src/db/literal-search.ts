import { or, sql, type SQLWrapper } from "drizzle-orm";
import { nonAsciiVariants, sqliteComparisonGlob, sqliteComparisonKey } from "./sqlite-lowercase";

export const postgresLiteralPosition = (q: string) => {
  const needle = sqliteComparisonKey(q);
  // Fold ASCII in the C locale. Limit translate() to variants that can match
  // this needle, including non-ASCII variants of ASCII letters such as İ.
  const variants = nonAsciiVariants(needle);
  const replacements = sqliteComparisonKey(variants);
  return (column: SQLWrapper) => {
    const ascii = sql`lower(${column} collate "C")`;
    const key = variants ? sql`translate(${ascii}, ${variants}, ${replacements})` : ascii;
    return sql`strpos(${key}, ${needle})`;
  };
};

export const postgresLiteralSearch = (q: string) => {
  const position = postgresLiteralPosition(q);
  return (column: SQLWrapper) => sql`${position(column)} > 0`;
};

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

/** Match only the directory fields visible in both the picker and the administrator roster. */
export function directorySearch(
  users: { displayName: SQLWrapper; email: SQLWrapper },
  search: typeof postgresLiteralSearch,
  q?: string,
) {
  if (!q) return undefined;
  const matches = search(q);
  return or(matches(users.displayName), matches(users.email));
}
