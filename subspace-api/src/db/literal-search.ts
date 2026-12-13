import { sql, type SQLWrapper } from "drizzle-orm";

export const postgresLiteralSearch = (q: string) => (column: SQLWrapper) =>
  sql`strpos(lower(${column}), lower(${q})) > 0`;

/** Search a stored comparison key, or an ASCII identifier folded with lower(). */
export const sqliteLiteralSearch = (needle: string) => (column: SQLWrapper) =>
  sql`instr(${column}, ${needle}) > 0`;
