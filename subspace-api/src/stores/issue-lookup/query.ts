import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import { isUuid } from "../../validation";
import type { InitiativePolicy } from "../initiative-access/policy";
import { readableIds } from "../initiative-access/query";
import { resolveIssueReferences } from "./reference";

type Schema = typeof postgres | typeof sqlite;

type Reader<Row> = (
  where: SQL | undefined,
) => Effect.Effect<readonly Row[], EffectDrizzleQueryError>;

/**
 * Matches the issue that a UUID or a key names. A key that an issue had before it moved still names
 * that issue, even when another issue holds the key now.
 */
export function issueByReference(
  { issues, issueAliases }: Pick<Schema, "issues" | "issueAliases">,
  organisationId: string,
  reference: string,
) {
  const inOrganisation = eq(issues.organisationId, organisationId);
  if (isUuid(reference)) return and(inOrganisation, eq(issues.id, reference.toLowerCase()));
  const identifier = reference.toUpperCase();
  return and(
    inOrganisation,
    sql`${issues.id} = coalesce(
      (select ${issueAliases.issueId} from ${issueAliases} where ${and(
        eq(issueAliases.organisationId, organisationId),
        eq(issueAliases.identifier, identifier),
      )}),
      (select ${issues.id} from ${issues} where ${and(
        inOrganisation,
        eq(issues.identifier, identifier),
      )}))`,
  );
}

/** The issues that many references name, each as `issueByReference` would find it, in two reads. */
export function issueBatchLookup<Row extends { id: string; identifier: string }>(
  { issues, issueAliases, projects }: Pick<Schema, "issues" | "issueAliases" | "projects">,
  readIssues: (first: SQL | undefined, second?: SQL) => ReturnType<Reader<Row>>,
  readAliases: Reader<{ readonly identifier: string; readonly issueId: string }>,
  organisationId: string,
  references: readonly string[],
  policy: InitiativePolicy | null,
) {
  const visible = policy
    ? inArray(
        issues.projectId,
        readableIds(projects, issues).readableProjects({ organisationId }, policy),
      )
    : undefined;
  const matching = (match: SQL) => and(eq(issues.organisationId, organisationId), match, visible);
  return resolveIssueReferences(
    references,
    (identifiers) =>
      readAliases(
        and(
          eq(issueAliases.organisationId, organisationId),
          inArray(issueAliases.identifier, identifiers),
        ),
      ),
    (ids, identifiers) => {
      const byId = ids.length ? matching(inArray(issues.id, ids)) : undefined;
      const byIdentifier = identifiers.length
        ? matching(inArray(issues.identifier, identifiers))
        : undefined;
      if (byId) return readIssues(byId, byIdentifier);
      return byIdentifier ? readIssues(byIdentifier) : Effect.succeed([]);
    },
  );
}
