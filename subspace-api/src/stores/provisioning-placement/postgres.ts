import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { initiativePlacements } from "../../initiatives";
import { auditLogs } from "../../schema";
import { fleetOwnershipPostgres } from "../fleet-ownership/postgres";
import { githubReadSettingsPostgres } from "../github-read-settings/postgres";
import { initiativeWritesPostgres } from "../initiative-writes/postgres";
import type { ProvisioningPlacementStore } from "./contract";

/** The provisioning placement store inside the caller's PostgreSQL transaction. */
export function provisioningPlacementPostgres(db: EffectPgDatabase): ProvisioningPlacementStore {
  return {
    placements: (organisationId, selector) => initiativePlacements(db, organisationId, selector),
    initiatives: initiativeWritesPostgres(db),
    ownership: fleetOwnershipPostgres(db),
    github: githubReadSettingsPostgres(db),
    audit: (organisationId, fields) =>
      db
        .insert(auditLogs)
        .values({
          ...fields,
          organisationId,
          actorType: "integration",
          actorId: null,
          actorDisplayName: "Fleet provisioning",
          source: "cli",
        })
        .pipe(Effect.asVoid),
  };
}
