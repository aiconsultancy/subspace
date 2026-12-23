import { sql, type SQLWrapper } from "drizzle-orm";

// Preserve the millisecond precision of the original JavaScript sort keys.
export const issueOldestOrder = (column: SQLWrapper) =>
  sql`(floor(extract(epoch from (${column} at time zone 'UTC')) * 1000)::bigint)`;
export const issueTimeOrder = (column: SQLWrapper) =>
  sql`(-floor(extract(epoch from (${column} at time zone 'UTC')) * 1000)::bigint)`;
export const issuePriorityOrder = (column: SQLWrapper) => sql`coalesce(nullif(${column}, 0), 5)`;

export const rankStep = 1_048_576;
export const issueDueOrder = (column: SQLWrapper) =>
  sql`coalesce(${column} - date '1970-01-01', 4000000)`;
export const issueDueOrderSqlite = (column: SQLWrapper) =>
  sql`coalesce(cast(julianday(${column}) - 2440587.5 as integer), 4000000)`;
