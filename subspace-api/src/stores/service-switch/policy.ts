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

/**
 * The switch's operations, each run in the one transaction the command's store opened. They only
 * read the switch or turn it off: nothing in this release turns it on (the API README's "Enabling
 * service identities, and rolling back").
 */
export interface ServiceSwitchStore {
  /** Whether this database has the switch at all: false before its migration. */
  readonly available: () => Query<boolean>;
  /** The switch, or undefined when its row is missing. */
  readonly enabled: () => Query<boolean | undefined>;
  /**
   * The switch as it stands, locked FOR UPDATE first in the transaction, or undefined when its row
   * is missing. Enrolment, reactivation and key registration read it FOR SHARE before their
   * organisation lock (`serviceGuardedTransaction`), so they finish first or wait.
   */
  readonly lockSwitch: () => Query<boolean | undefined>;
  /** Turns the switch off and returns how many rows changed: one, or the row is missing. */
  readonly turnOff: (at: Date) => Query<number>;
  /** Puts back a missing switch row, off. */
  readonly restoreOff: (at: Date) => Query<void>;
  /**
   * Locks every organisation (`lockOrganisations`), after the switch and before any agent or key:
   * the order every gated write takes (switch, organisation, then its users and keys) and the lock
   * proposals, comments and agent changes take first, so `disable` neither deadlocks with one in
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
      /** Null when the switch's row is missing: neither on nor off, and the command fails. */
      readonly enabled: boolean | null;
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
      enabled: (yield* store.enabled()) ?? null,
      identities: identities.length,
      active: identities.filter(({ active }) => active).length,
      activeKeys: yield* store.activeKeys(),
    } satisfies ServiceSwitchStatus;
  });

/** Audits the switch turned off, in every organisation. */
const switchedOff = (store: ServiceSwitchStore) =>
  Effect.flatMap(store.organisations(), (organisations) =>
    Effect.forEach(
      organisations,
      (organisationId) =>
        store.audit(
          command(organisationId, {
            action: "serviceIdentitiesDisabled",
            entityType: "ServiceIdentitySwitch",
            summary: "Disabled service identities for this installation.",
            changes: { enabled: false },
          }),
        ),
      { discard: true },
    ),
  );

/** What `disable` did; `restoredSwitchRow` means the row was missing, and the command fails. */
export interface ServiceSwitchDisabled {
  readonly available: true;
  readonly deactivated: number;
  readonly revoked: number;
  readonly restoredSwitchRow?: true;
}

/**
 * Turns service identities off before an older API may serve the database. It locks the switch
 * first, so that enrolment, reactivation and key writes in progress finish before it or see it off.
 * When the switch is off and no service identity exists, there is nothing to retire, and it stops
 * there, holding no organisation. Otherwise it locks every organisation, turns the switch off, then
 * deactivates every service identity and revokes every service key, auditing each change, in the
 * same transaction. Only a change of the switch is timestamped and audited, so a retry records
 * nothing new. Re-enabling needs new keys.
 *
 * A missing switch row is put back, off, and everything is retired as usual, so that no identity
 * stays active; the result says so, and the command then fails. A database without the switch has
 * nothing to disable.
 */
export const disableServiceIdentities = (store: ServiceSwitchStore, at: Date) =>
  Effect.gen(function* () {
    if (!(yield* store.available())) return { available: false as const };
    const was = yield* store.lockSwitch();
    if (was === false && (yield* store.identities()).length === 0)
      return { available: true, deactivated: 0, revoked: 0 } satisfies ServiceSwitchDisabled;
    yield* store.lockOrganisations();
    if (was === undefined) yield* store.restoreOff(at);
    else if (was && (yield* store.turnOff(at)) !== 1)
      return yield* Effect.fail(new Error("The service identity switch row is missing."));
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
    if (was !== false) yield* switchedOff(store);
    return {
      available: true,
      deactivated: active.length,
      revoked: revoked.length,
      ...(was === undefined ? { restoredSwitchRow: true as const } : {}),
    } satisfies ServiceSwitchDisabled;
  });
