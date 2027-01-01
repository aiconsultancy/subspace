import { and, eq, ne, sql } from "drizzle-orm";
import { Effect } from "effect";
import type * as sqlite from "../../db/sqlite-schema";
import { databaseFailure } from "../../middleware";
import { isProblem, problemTypes, typedProblem } from "../../problems";
import type * as postgres from "../../schema";
import { duplicateTarget } from "../issue-relations/query";
import type { SummaryRow } from "../issue-summary/summary";

type Tables = Pick<typeof postgres | typeof sqlite, "issues" | "issueLabels" | "issueRelations">;

/** Read the saved label membership and duplicate edge with the saved issue row. */
export function savedIssueFields(
  tables: Tables,
  organisationId: string,
  issueId: string,
  backend: "postgres" | "sqlite",
) {
  const { issueLabels } = tables;
  const ids = sql`cast(${issueLabels.labelId} as text)`;
  const aggregate =
    backend === "postgres" ? sql`string_agg(${ids}, ',')` : sql`group_concat(${ids}, ',')`;
  return {
    labelIds: sql`coalesce((select ${aggregate} from ${issueLabels}
      where ${and(eq(issueLabels.organisationId, organisationId), eq(issueLabels.issueId, issueId))}
    ), '')`.mapWith((value) => (typeof value === "string" && value ? value.split(",") : [])),
    duplicateId: duplicateTarget(tables, organisationId),
  };
}

export type SavedIssueRow = SummaryRow & {
  readonly labelIds: readonly string[];
  readonly duplicateId: string | null;
};

/** A saved parent stays the parent, even if it was moved under the issue meanwhile. */
export const childrenOf = (
  { issues }: Pick<typeof postgres | typeof sqlite, "issues">,
  { id, parentId }: Pick<SummaryRow["issue"], "id" | "parentId">,
) => and(eq(issues.parentId, id), parentId ? ne(issues.id, parentId) : undefined);

/** The write is committed before this read begins. */
export function readSavedIssue<A, E, R>(
  { identifier, version }: Pick<SummaryRow["issue"], "identifier" | "version">,
  read: Effect.Effect<A, E, R>,
) {
  return Effect.catch(
    read,
    Effect.fnUntraced(function* (error: E) {
      if (isProblem(error)) return yield* Effect.fail(error);
      yield* Effect.logError("Could not read the saved issue", databaseFailure(error));
      return yield* Effect.fail({
        ...typedProblem(
          500,
          problemTypes.savedNotRead,
          `${identifier} was saved, but it could not be read back. Open it instead of sending this again.`,
        ),
        savedIssue: identifier,
        currentVersion: version,
      });
    }),
  );
}
