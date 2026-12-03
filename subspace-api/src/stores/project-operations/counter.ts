import { and, eq, sql, type SQL } from "drizzle-orm";
import { Effect, Schema } from "effect";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

const CounterRows = Schema.Array(Schema.Struct({ nextIssueNumber: Schema.Int }));
const decodeCounters = Schema.decodeUnknownEffect(CounterRows);

/**
 * The project's issue counter after one reservation. The reserved issue number is one less than
 * `nextIssueNumber`, which the caller of `takeIssueNumber` relies on.
 */
export type IssueNumberRow = (typeof CounterRows.Type)[number];

type CounterTable = typeof postgres.projects | typeof sqlite.projects;

/** The caller supplies its transaction. Both engines reserve by updating and returning one row. */
export function takeIssueNumberWith<E>(
  run: (statement: SQL) => Effect.Effect<readonly unknown[], E>,
  table: CounterTable,
  organisationId: string,
  projectId: string,
) {
  const counter = sql.identifier(table.nextIssueNumber.name);
  const project = and(
    eq(table.organisationId, organisationId.toLowerCase()),
    eq(table.id, projectId.toLowerCase()),
  );
  return run(sql`
    update ${table}
    set ${counter} = ${counter} + 1
    where ${project}
    returning ${counter} as "nextIssueNumber"
  `).pipe(Effect.flatMap(decodeCounters));
}
