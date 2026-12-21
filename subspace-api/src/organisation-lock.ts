import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { Database } from "./db";
import { organisations } from "./schema";

type Db = (typeof Database)["Service"];

/**
 * Locks the organisation's row FOR NO KEY UPDATE, which every write to its members, agents,
 * fleets, ships and invites takes before their rows. A leaf module, so that any domain module can
 * take it without importing another domain.
 */
export const lockOrganisation = (
  db: Db,
  organisationId: string,
  strength: "no key update" | "update" = "no key update",
) =>
  db
    .select({ id: organisations.id })
    .from(organisations)
    .where(eq(organisations.id, organisationId))
    .for(strength);

/** Runs work in one transaction that first takes the organisation's ordinary lock. */
export const organisationTransaction = <A, E>(
  db: Db,
  organisationId: string,
  work: (tx: Db) => Effect.Effect<A, E>,
) => db.transaction((tx) => Effect.andThen(lockOrganisation(tx, organisationId), work(tx)));

export const lockInitiativeWrites = (db: Db, organisationId: string) =>
  lockOrganisation(db, organisationId, "update");

/**
 * Locks every organisation FOR NO KEY UPDATE, in ID order: what `disable` takes after the service
 * identity switch and before any user or key (stores/service-switch/policy.ts). It conflicts with
 * each organisation's ordinary lock and with `lockInitiativeWrites`, but not with the KEY SHARE a
 * foreign key takes, so inserts that only reference an organisation carry on.
 */
export const lockOrganisations = (db: Db) =>
  db
    .select({ id: organisations.id })
    .from(organisations)
    .orderBy(organisations.id)
    .for("no key update");
