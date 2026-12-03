import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { requireProjectWrite, scopedInitiativePolicy } from "../../initiative-policy";
import type { ProjectAccess } from "./contract";

/** The initiative checks on the PostgreSQL transaction the caller holds under the organisation lock. */
export function projectAccessPostgres(db: EffectPgDatabase): ProjectAccess {
  return {
    scopedPolicy: (member) => scopedInitiativePolicy(db, member),
    requireProjectWrite: (member, project) => requireProjectWrite(db, member, project),
  };
}
