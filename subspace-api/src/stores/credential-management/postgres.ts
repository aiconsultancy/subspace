import type { ServiceWrite } from "../service-switch/guard";
import { reissueServiceCredential } from "./policy";
import { and, asc, desc, eq, isNotNull } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { hasConstraint } from "../../fleets";
import { organisationTransaction } from "../../organisation-lock";
import { agentCredentials, serviceAgents, users } from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import { activeCredentialFingerprint } from "../sign-in-queries";
import type {
  CredentialEdits,
  CredentialInsert,
  CredentialReads,
  CredentialStore,
} from "./contract";

export function credentialReadsPostgres(db: EffectPgDatabase): CredentialReads {
  return {
    activeCredential: (fingerprint) =>
      Effect.map(
        db
          .select()
          .from(agentCredentials)
          .where(activeCredentialFingerprint(agentCredentials, fingerprint)),
        (rows) => rows[0],
      ),
    revokedInOrganisation: (organisationId, fingerprint) =>
      Effect.map(
        db
          .select({ id: agentCredentials.id })
          .from(agentCredentials)
          .where(
            and(
              eq(agentCredentials.organisationId, organisationId),
              eq(agentCredentials.fingerprint, fingerprint),
              isNotNull(agentCredentials.revokedAt),
            ),
          )
          .limit(1),
        (rows) => rows.length > 0,
      ),
    agentExists: (organisationId, agentId) =>
      Effect.map(
        db
          .select({ id: users.id })
          .from(users)
          .where(
            and(
              eq(users.organisationId, organisationId),
              eq(users.id, agentId),
              isNotNull(users.agentRank),
            ),
          ),
        (rows) => rows.length > 0,
      ),
    isServiceAgent: (organisationId, agentId) =>
      Effect.map(
        db
          .select({ id: serviceAgents.userId })
          .from(serviceAgents)
          .where(
            and(
              eq(serviceAgents.organisationId, organisationId),
              eq(serviceAgents.userId, agentId),
            ),
          ),
        (rows) => rows.length > 0,
      ),
    listCredentials: (organisationId, agentId) =>
      db
        .select()
        .from(agentCredentials)
        .where(
          and(
            eq(agentCredentials.organisationId, organisationId),
            eq(agentCredentials.userId, agentId),
          ),
        )
        .orderBy(desc(agentCredentials.createdAt), asc(agentCredentials.id)),
  };
}

/** The PostgreSQL mutations, in the transaction a caller opened and, when it needs one, its lock. */
export function credentialEditsPostgres(tx: EffectPgDatabase): CredentialEdits {
  return {
    ...credentialReadsPostgres(tx),
    insert: (values) => insertCredential(tx, values, "ordinary"),
    lockCredential: (organisationId, agentId, credentialId) =>
      Effect.map(
        tx
          .select()
          .from(agentCredentials)
          .where(
            and(
              eq(agentCredentials.organisationId, organisationId),
              eq(agentCredentials.userId, agentId),
              eq(agentCredentials.id, credentialId),
            ),
          )
          .for("update"),
        ([row]) => row,
      ),
    revoke: (credentialId, revokedById) =>
      Effect.map(
        tx
          .update(agentCredentials)
          .set({ revokedAt: new Date(), revokedById })
          .where(eq(agentCredentials.id, credentialId))
          .returning(),
        ([row]) => row!,
      ),
    audit: (actor, fields) => Effect.asVoid(recordAuditPostgres(tx, actor, fields)),
  };
}

export function credentialStorePostgres(db: EffectPgDatabase): CredentialStore {
  return {
    reads: credentialReadsPostgres(db),
    transaction: (work, organisationId) =>
      organisationTransaction(db, organisationId, (tx) => work(credentialEditsPostgres(tx))),
  };
}

/** The trigger consumes the restoration mark in the same statement. Only the leased issuer gets this operation. */
export function serviceReissuePostgres(tx: EffectPgDatabase, lease: ServiceWrite) {
  return reissueServiceCredential(tx, lease, (locked) => ({
    ...credentialReadsPostgres(locked),
    audit: (actor, fields) => Effect.asVoid(recordAuditPostgres(locked, actor, fields)),
    insertRestoration: (values) => insertCredential(locked, values, "restore"),
  }));
}

function insertCredential(
  tx: EffectPgDatabase,
  values: CredentialInsert,
  purpose: "ordinary" | "restore",
) {
  return tx
    .insert(agentCredentials)
    .values({ ...values, restoreService: purpose === "restore" })
    .returning()
    .pipe(
      Effect.map(([row]) => row),
      Effect.catchIf(
        (error) => hasConstraint(error, "agent_credentials_active_fingerprint"),
        () => Effect.succeed(undefined),
      ),
    );
}
