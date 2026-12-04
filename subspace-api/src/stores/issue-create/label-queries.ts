import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import { canonicalId } from "../workflow/scopes";

/** Label assignments on the caller's transaction, after the policy validates the complete set. */
export function issueLabelQueries<E>(
  run: <Row extends object>(statement: SQL) => Effect.Effect<Row[], E>,
  tables: Pick<typeof postgres | typeof sqlite, "labels" | "issueLabels">,
  organisationId: string,
) {
  const { labels, issueLabels } = tables;
  const org = canonicalId(organisationId);
  return {
    activeLabels: (ids: readonly string[]) =>
      run<{ id: string }>(sql`
        select ${labels.id} as "id" from ${labels}
        where ${eq(labels.organisationId, org)} and ${labels.state} = 'active'
          and ${inArray(labels.id, ids.map(canonicalId))}
      `).pipe(Effect.map((rows) => rows.map(({ id }) => id))),
    replaceLabels: (issueId: string, ids: readonly string[]) =>
      Effect.gen(function* () {
        const issue = canonicalId(issueId);
        yield* run(sql`
          delete from ${issueLabels}
          where ${and(eq(issueLabels.organisationId, org), eq(issueLabels.issueId, issue))}
        `);
        if (ids.length)
          yield* run(sql`
            insert into ${issueLabels} (organisation_id, issue_id, label_id)
            values ${sql.join(
              ids.map(
                (id) => sql`(${sql.param(org, issueLabels.organisationId)},
                  ${sql.param(issue, issueLabels.issueId)},
                  ${sql.param(canonicalId(id), issueLabels.labelId)})`,
              ),
              sql`, `,
            )}
          `);
      }),
  };
}
