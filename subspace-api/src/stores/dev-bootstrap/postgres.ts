import { and, eq } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { fleets, initiativeMemberships, initiatives, organisations, users } from "../../schema";
import { usernameEditsPostgres } from "../usernames/postgres";
import type { DevBootstrapEdits, DevSignIn } from "./contract";
import { existingDevTokenAllowedWith, localMemberWith } from "./policy";

/**
 * The PostgreSQL operations of a development sign-in. `lockOrganisation` takes the organisation's
 * row lock, which serialises first sign-ins and username allocation in the organisation.
 */
export function devBootstrapEditsPostgres(tx: EffectPgDatabase): DevBootstrapEdits {
  return {
    usernames: usernameEditsPostgres(tx),
    organisation: (externalId) =>
      Effect.gen(function* () {
        const [created] = yield* tx
          .insert(organisations)
          .values({ provider: "dev", externalId })
          .onConflictDoNothing()
          .returning();
        if (created) return { id: created.id, created: true };
        const [existing] = yield* tx
          .select()
          .from(organisations)
          .where(and(eq(organisations.provider, "dev"), eq(organisations.externalId, externalId)));
        return { id: existing!.id, created: false };
      }),
    memberWithSubject: (organisationId, subject) =>
      Effect.map(
        tx
          .select()
          .from(users)
          .where(and(eq(users.organisationId, organisationId), eq(users.subject, subject))),
        (rows) => rows[0],
      ),
    addMember: (member) => Effect.map(tx.insert(users).values(member).returning(), ([row]) => row!),
    addFleet: (fleet) => Effect.map(tx.insert(fleets).values(fleet).returning(), ([row]) => row!),
    addInitiative: (initiative) =>
      Effect.map(tx.insert(initiatives).values(initiative).returning(), ([row]) => row!),
    addMembership: (membership) =>
      Effect.asVoid(tx.insert(initiativeMemberships).values(membership)),
  };
}

/** A development sign-in on PostgreSQL, in its own transaction. */
export const localMemberPostgres = (db: EffectPgDatabase, sign: DevSignIn) =>
  db.transaction((tx) => localMemberWith(devBootstrapEditsPostgres(tx), sign));

export function existingDevTokenAllowedPostgres(db: EffectPgDatabase, org: string, email: string) {
  return existingDevTokenAllowedWith(
    db.select({ id: organisations.id }).from(organisations).limit(1),
    db
      .select({ id: users.id })
      .from(users)
      .innerJoin(organisations, eq(users.organisationId, organisations.id))
      .where(
        and(
          eq(organisations.provider, "dev"),
          eq(organisations.externalId, org),
          eq(users.subject, email),
        ),
      ),
  );
}
