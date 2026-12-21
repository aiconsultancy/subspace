import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { CredentialScope, KeyAlgorithm } from "../../agent-keys";
import type { agentCredentials } from "../../schema";
import type { AuditActor, AuditFields } from "../audit/contract";
import type { ServiceSwitch } from "../service-switch/guard";

export type CredentialRow = typeof agentCredentials.$inferSelect;

/** A credential ready to write: its certificate checked, its scopes sorted and unique. */
export interface CredentialInsert {
  readonly organisationId: string;
  readonly userId: string;
  readonly fingerprint: string;
  readonly algorithm: KeyAlgorithm;
  readonly certificate: string;
  readonly publicKey: string;
  readonly scopes: CredentialScope[];
  readonly label: string | null;
  readonly createdById: string | null;
  readonly enrolmentTokenId: string | null;
  readonly pairingInviteId: string | null;
}

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/** The reads a backend makes outside a mutation, each as the backend has always run them. */
export interface CredentialReads {
  /** The active credential with this fingerprint, in any organisation. */
  readonly activeCredential: (fingerprint: string) => Query<CredentialRow | undefined>;
  readonly revokedInOrganisation: (organisationId: string, fingerprint: string) => Query<boolean>;
  /** Whether the organisation has an agent with this ID: a person with the ID does not count. */
  readonly agentExists: (organisationId: string, agentId: string) => Query<boolean>;
  /** Whether the agent is a service identity, confined to one project (`service-identity.ts`). */
  readonly isServiceAgent: (organisationId: string, agentId: string) => Query<boolean>;
  readonly listCredentials: (
    organisationId: string,
    agentId: string,
  ) => Query<readonly CredentialRow[]>;
}

/** The operations of a mutation, each run in the transaction its store opened. */
export interface CredentialEdits extends CredentialReads {
  /**
   * Undefined when an active credential already has the fingerprint, in any organisation. A
   * PostgreSQL transaction is aborted at that point, so the caller must fail and roll it back.
   */
  readonly insert: (values: CredentialInsert) => Query<CredentialRow | undefined>;
  readonly lockCredential: (
    organisationId: string,
    agentId: string,
    credentialId: string,
  ) => Query<CredentialRow | undefined>;
  readonly revoke: (credentialId: string, revokedById: string) => Query<CredentialRow>;
  readonly audit: (actor: AuditActor, fields: AuditFields) => Query<void>;
}

export interface CredentialStore {
  readonly reads: CredentialReads;
  /** Runs the work in one transaction; PostgreSQL first takes the organisation's lock. */
  readonly transaction: <A, E>(
    work: (tx: CredentialEdits) => Effect.Effect<A, E>,
    organisationId: string,
  ) => Effect.Effect<A, E | SqlError | EffectDrizzleQueryError>;
  /**
   * Runs the registration of a key that may be a service identity's, in one transaction under
   * `serviceGuardedTransaction`: the switch, then the organisation's lock. The work gets the switch.
   */
  readonly keyTransaction: <A, E>(
    work: (tx: CredentialEdits, serviceSwitch: ServiceSwitch) => Effect.Effect<A, E>,
    organisationId: string,
  ) => Effect.Effect<A, E | SqlError | EffectDrizzleQueryError>;
}
