import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import type { AuditFields } from "../audit/contract";
import type { AuditWrite } from "../member-registration/contract";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

type Identity = { readonly organisationId: string; readonly id: string; readonly active: boolean };
type RevokedKey = {
  readonly organisationId: string;
  readonly id: string;
  readonly userId: string;
  readonly fingerprint: string;
};

/** The switch's operations, each run in the one transaction the command's store opened. */
export interface ServiceSwitchStore {
  /** Whether this database has the switch at all: false before its migration. */
  readonly available: () => Query<boolean>;
  readonly enabled: () => Query<boolean>;
  /**
   * The switch as it stands, locked FOR UPDATE first in the transaction: enrolment, reactivation and
   * key registration read it FOR SHARE before their organisation lock, so they finish first or wait.
   */
  readonly lockSwitch: () => Query<boolean | undefined>;
  /** Sets the switch and returns how many rows changed: one, or the singleton is missing. */
  readonly set: (enabled: boolean, at: Date) => Query<number>;
  /**
   * Locks every organisation, in one order, after the switch and before any agent or key: the order
   * every gated write takes (switch, organisation, then its users and keys), and the lock an
   * administrator's agent change takes, so `disable` neither deadlocks with a proposal or comment in
   * flight nor changes an agent between another change's version check and its write.
   */
  readonly lockOrganisations: () => Query<void>;
  readonly identities: () => Query<readonly Identity[]>;
  /** Every organisation the installation serves, each of which audits a change of the switch. */
  readonly organisations: () => Query<readonly string[]>;
  /**
   * Deactivates every active service identity as an administrator's deactivation does, version and
   * time included, and returns the ones it changed.
   */
  readonly deactivate: (at: Date) => Query<readonly Omit<Identity, "active">[]>;
  /** Revokes every unrevoked key of a service identity. */
  readonly revokeKeys: (at: Date) => Query<readonly RevokedKey[]>;
  readonly activeKeys: () => Query<number>;
  readonly audit: (row: AuditWrite) => Query<void>;
}

/** What `status` prints: whether the switch exists and is on, and how much it governs. */
export type ServiceSwitchStatus =
  | { readonly available: false }
  | {
      readonly available: true;
      readonly enabled: boolean;
      readonly identities: number;
      readonly active: number;
      readonly activeKeys: number;
    };

const command = (organisationId: string, fields: AuditFields): AuditWrite => ({
  ...fields,
  organisationId,
  actorType: "integration",
  actorId: null,
  actorDisplayName: "Service identities command",
  actorRank: null,
  source: "cli",
});

export const serviceSwitchStatus = (store: ServiceSwitchStore) =>
  Effect.gen(function* () {
    if (!(yield* store.available())) return { available: false } satisfies ServiceSwitchStatus;
    const identities = yield* store.identities();
    return {
      available: true,
      enabled: yield* store.enabled(),
      identities: identities.length,
      active: identities.filter(({ active }) => active).length,
      activeKeys: yield* store.activeKeys(),
    } satisfies ServiceSwitchStatus;
  });

const switched = (store: ServiceSwitchStore, enabled: boolean) =>
  Effect.flatMap(store.organisations(), (organisations) =>
    Effect.forEach(
      organisations,
      (organisationId) =>
        store.audit(
          command(organisationId, {
            action: enabled ? "serviceIdentitiesEnabled" : "serviceIdentitiesDisabled",
            entityType: "ServiceIdentitySwitch",
            summary: enabled
              ? "Enabled service identities for this installation."
              : "Disabled service identities for this installation.",
            changes: { enabled },
          }),
        ),
      { discard: true },
    ),
  );

const missingSwitch = () => new Error("The service identity switch row is missing.");

/** The switch's state, locked first in the transaction; a missing singleton is an error. */
const lockedSwitch = (store: ServiceSwitchStore) =>
  Effect.flatMap(store.lockSwitch(), (enabled) =>
    enabled === undefined ? Effect.fail(missingSwitch()) : Effect.succeed(enabled),
  );

/** Changes the switch, failing unless exactly its one row changed. */
const setSwitch = (store: ServiceSwitchStore, enabled: boolean, at: Date) =>
  Effect.flatMap(store.set(enabled, at), (changed) =>
    changed === 1 ? Effect.void : Effect.fail(missingSwitch()),
  );

/**
 * Turns service identities on. Nothing in this release calls it outside tests: the command refuses
 * `enable` until the deployment can supply proof it can validate (scripts/service-identities.ts).
 * Fails on a database without the switch or its row.
 */
export const enableServiceIdentities = (store: ServiceSwitchStore, at: Date) =>
  Effect.gen(function* () {
    if (!(yield* store.available()))
      return yield* Effect.fail(new Error("This database has no service identity switch."));
    if (yield* lockedSwitch(store)) return;
    yield* setSwitch(store, true, at);
    yield* switched(store, true);
  });

/**
 * Turns service identities off before an older API may serve the database: the switch first, so that
 * enrolment, reactivation and key writes in progress finish before it or see it off, then every
 * organisation; then every service key is revoked and every service identity deactivated, each change
 * audited, in the same transaction. Only a change of the switch is timestamped and audited, so a
 * retry records nothing new. Re-enabling needs new keys. A database without the switch has nothing to
 * disable; one without its row is an error.
 */
export const disableServiceIdentities = (store: ServiceSwitchStore, at: Date) =>
  Effect.gen(function* () {
    if (!(yield* store.available())) return { available: false as const };
    const wasEnabled = yield* lockedSwitch(store);
    yield* store.lockOrganisations();
    if (wasEnabled) yield* setSwitch(store, false, at);
    const active = yield* store.deactivate(at);
    for (const identity of active)
      yield* store.audit(
        command(identity.organisationId, {
          action: "agentDeactivated",
          entityType: "Agent",
          entityId: identity.id,
          summary: "Deactivated a service identity when service identities were disabled.",
          changes: { rank: "crew", active: false },
        }),
      );
    const revoked = yield* store.revokeKeys(at);
    for (const key of revoked)
      yield* store.audit(
        command(key.organisationId, {
          action: "agentCredentialRevoked",
          entityType: "AgentCredential",
          entityId: key.id,
          summary: "Revoked a service identity's key when service identities were disabled.",
          changes: { agentId: key.userId, fingerprint: key.fingerprint },
        }),
      );
    if (wasEnabled) yield* switched(store, false);
    return { available: true as const, deactivated: active.length, revoked: revoked.length };
  });
