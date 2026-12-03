import { eq } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { lockOrganisation } from "../../organisation-lock";
import { enrolmentTokens } from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import { findFleetPostgres } from "../fleet-lookup/postgres";
import { tokenQueries } from "./queries";
import type {
  EnrolmentTokenEdits,
  EnrolmentTokenReads,
  EnrolmentTokenStore,
  NewTokenRow,
} from "./contract";

const query = tokenQueries(enrolmentTokens);

export function insertTokenPostgres(tx: EffectPgDatabase, row: NewTokenRow) {
  return Effect.map(tx.insert(enrolmentTokens).values(row).returning(), ([stored]) => stored!);
}

export function enrolmentTokenReadsPostgres(db: EffectPgDatabase): EnrolmentTokenReads {
  return {
    fleet: (organisationId, reference) =>
      Effect.map(findFleetPostgres(db, organisationId, reference), ([fleet]) => fleet),
    tokens: (organisationId, fleetId) =>
      db
        .select()
        .from(enrolmentTokens)
        .where(query.scope(organisationId, fleetId))
        .orderBy(...query.order),
  };
}

/** The PostgreSQL writes of an issue or revocation, in the transaction it opened. */
export function enrolmentTokenEditsPostgres(tx: EffectPgDatabase): EnrolmentTokenEdits {
  return {
    ...enrolmentTokenReadsPostgres(tx),
    lockOrganisation: (organisationId) => Effect.asVoid(lockOrganisation(tx, organisationId)),
    lockToken: (organisationId, fleetId, tokenId) =>
      Effect.map(
        tx
          .select()
          .from(enrolmentTokens)
          .where(query.token(organisationId, fleetId, tokenId))
          .for("update"),
        ([row]) => row,
      ),
    insert: (row) => insertTokenPostgres(tx, row),
    revoke: (tokenId, revokedById, now) =>
      Effect.map(
        tx
          .update(enrolmentTokens)
          .set({ revokedAt: now, revokedById })
          .where(eq(enrolmentTokens.id, tokenId))
          .returning(),
        ([row]) => row!,
      ),
    audit: (actor, fields) => Effect.asVoid(recordAuditPostgres(tx, actor, fields)),
  };
}

export function enrolmentTokenStorePostgres(db: EffectPgDatabase): EnrolmentTokenStore {
  return {
    reads: enrolmentTokenReadsPostgres(db),
    transaction: (work) => db.transaction((tx) => work(enrolmentTokenEditsPostgres(tx))),
  };
}
