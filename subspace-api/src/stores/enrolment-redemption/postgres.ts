import { and, eq, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { lockOrganisation } from "../../organisation-lock";
import { auditLogs, enrolmentTokens, fleets, ships } from "../../schema";
import { agentEditsPostgres } from "../agent-catalogue/postgres";
import { credentialEditsPostgres } from "../credential-management/postgres";
import type {
  EnrolmentCheckEdits,
  EnrolmentRedemptionEdits,
  EnrolmentRedemptionStore,
} from "./contract";

/** The unlocked reads of an enrolment check, on PostgreSQL's connection without a transaction. */
export function enrolmentCheckEditsPostgres(db: EffectPgDatabase): EnrolmentCheckEdits {
  return {
    fleet: (organisationId, fleetId) =>
      Effect.map(
        db
          .select()
          .from(fleets)
          .where(and(eq(fleets.organisationId, organisationId), eq(fleets.id, fleetId))),
        ([row]) => row,
      ),
    agents: agentEditsPostgres(db),
  };
}

/**
 * The PostgreSQL operations of an enrolment, run in the transaction the store opened under the
 * organisation's lock. The token is locked `FOR UPDATE`, its fleet and any ship `FOR SHARE`.
 */
export function enrolmentRedemptionEditsPostgres(tx: EffectPgDatabase): EnrolmentRedemptionEdits {
  return {
    ...enrolmentCheckEditsPostgres(tx),
    lockToken: (organisationId, tokenId) =>
      Effect.map(
        tx
          .select()
          .from(enrolmentTokens)
          .where(
            and(
              eq(enrolmentTokens.organisationId, organisationId),
              eq(enrolmentTokens.id, tokenId),
            ),
          )
          .for("update"),
        ([row]) => row,
      ),
    lockFleet: (organisationId, fleetId) =>
      Effect.map(
        tx
          .select()
          .from(fleets)
          .where(and(eq(fleets.organisationId, organisationId), eq(fleets.id, fleetId)))
          .for("share"),
        ([row]) => row,
      ),
    placeShip: (organisationId, fleetId, name) =>
      Effect.gen(function* () {
        yield* tx.insert(ships).values({ organisationId, fleetId, name }).onConflictDoNothing();
        const [ship] = yield* tx
          .select()
          .from(ships)
          .where(and(eq(ships.fleetId, fleetId), sql`lower(${ships.name}) = lower(${name})`))
          .for("share");
        return ship;
      }),
    credentials: credentialEditsPostgres(tx),
    useToken: (tokenId) =>
      Effect.map(
        tx
          .update(enrolmentTokens)
          .set({ uses: sql`${enrolmentTokens.uses} + 1` })
          .where(eq(enrolmentTokens.id, tokenId))
          .returning({ uses: enrolmentTokens.uses }),
        ([row]) => row!.uses,
      ),
    audit: (rows) => Effect.asVoid(tx.insert(auditLogs).values(rows)),
  };
}

export function enrolmentRedemptionStorePostgres(db: EffectPgDatabase): EnrolmentRedemptionStore {
  return {
    read: (work) => work(enrolmentCheckEditsPostgres(db)),
    transaction: (organisationId, work) =>
      db.transaction((tx) =>
        Effect.andThen(
          lockOrganisation(tx, organisationId),
          work(enrolmentRedemptionEditsPostgres(tx)),
        ),
      ),
  };
}
