import { and, eq, type SQL } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import { resolveIssue } from "./reference";

type Reader<Row> = (
  where: SQL | undefined,
) => Effect.Effect<readonly Row[], EffectDrizzleQueryError>;

export function issueLookup(
  issues: typeof postgres.issues | typeof sqlite.issues,
  aliases: typeof postgres.issueAliases | typeof sqlite.issueAliases,
  readIssue: Reader<typeof postgres.issues.$inferSelect>,
  readAlias: Reader<{ readonly id: string }>,
  organisationId: string,
  reference: string,
  visible?: SQL,
) {
  return resolveIssue(
    reference,
    (identifier) =>
      readAlias(
        and(eq(aliases.organisationId, organisationId), eq(aliases.identifier, identifier)),
      ).pipe(Effect.map(([row]) => row?.id)),
    ({ kind, value }) =>
      readIssue(
        and(
          eq(issues.organisationId, organisationId),
          kind === "id" ? eq(issues.id, value) : eq(issues.identifier, value),
          visible,
        ),
      ).pipe(Effect.map(([row]) => row)),
  );
}
