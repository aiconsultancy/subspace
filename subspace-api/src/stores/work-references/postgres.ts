import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { postgresReferenceIds } from "../../db/reference-ids";
import { readableIssueIds, readableProjectIds } from "../../initiative-policy";
import * as tables from "../../schema";
import { workReferenceStore } from "./query";

export function postgresWorkReferenceStore(db: Pick<EffectPgDatabase, "execute">) {
  return workReferenceStore(
    tables,
    (query) => db.execute(query, "objects"),
    (member, policy) => ({
      projects: readableProjectIds(member, policy),
      issues: readableIssueIds(member, policy),
    }),
    postgresReferenceIds,
  );
}
