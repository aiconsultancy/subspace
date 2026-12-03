import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import { pairedSubjectPrefix } from "../../identity";
import { lockOrganisation } from "../../organisation-lock";
import { agentCredentials, auditLogs, organisations, users } from "../../schema";
import { deviceCascadePostgres } from "../devices/postgres";
import { lockInitiativeWrites } from "../../organisation-lock";
import { pairingInviteEditsPostgres } from "../pairing-invite-ops/postgres";
import type { OwnerBootstrapEdits } from "./contract";

type Db = (typeof Database)["Service"];

/**
 * The PostgreSQL operations of an owner bootstrap, run in the caller's transaction. The caller
 * takes the organisation's lock with `lock` before it reads the owner or their devices.
 */
export function ownerEditsPostgres(tx: Db): OwnerBootstrapEdits {
  return {
    ...pairingInviteEditsPostgres(tx),
    ...deviceCascadePostgres(tx),
    organisation: (externalId) =>
      Effect.gen(function* () {
        const [created] = yield* tx
          .insert(organisations)
          .values({ provider: "pairing", externalId })
          .onConflictDoNothing()
          .returning({ id: organisations.id });
        // Nothing is inserted only when the organisation exists, so the select then finds it.
        const id =
          created?.id ??
          (yield* tx
            .select({ id: organisations.id })
            .from(organisations)
            .where(
              and(eq(organisations.provider, "pairing"), eq(organisations.externalId, externalId)),
            ))[0]!.id;
        return { id, created: Boolean(created) };
      }),
    lock: (organisationId, lock) =>
      Effect.asVoid(
        lock === "update"
          ? lockInitiativeWrites(tx, organisationId)
          : lockOrganisation(tx, organisationId),
      ),
    // Locked before `active` is read, so a concurrent change to the owner, such as a direct
    // deactivation, either commits first and is seen here or waits for this invite.
    owner: (organisationId) =>
      Effect.map(
        tx
          .select()
          .from(users)
          .where(
            and(
              eq(users.organisationId, organisationId),
              isNull(users.agentRank),
              eq(users.role, "admin"),
              sql`starts_with(${users.subject}, ${pairedSubjectPrefix})`,
            ),
          )
          .orderBy(asc(users.createdAt), asc(users.id))
          .limit(1)
          .for("no key update"),
        ([row]) => row,
      ),
    activate: (userId) =>
      Effect.asVoid(tx.update(users).set({ active: true }).where(eq(users.id, userId))),
    devices: (organisationId, userId) =>
      tx
        .select({
          id: agentCredentials.id,
          userId: agentCredentials.userId,
          fingerprint: agentCredentials.fingerprint,
          revokedAt: agentCredentials.revokedAt,
        })
        .from(agentCredentials)
        .where(
          and(
            eq(agentCredentials.organisationId, organisationId),
            eq(agentCredentials.userId, userId),
            isNull(agentCredentials.revokedAt),
          ),
        )
        .orderBy(asc(agentCredentials.createdAt), asc(agentCredentials.id))
        .for("update"),
    audit: (rows) => Effect.asVoid(tx.insert(auditLogs).values([...rows])),
  };
}
