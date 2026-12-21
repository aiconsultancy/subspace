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
  /** Sets the switch, first in its transaction, so that enrolment and key writes serialise. */
  readonly set: (enabled: boolean, at: Date) => Query<void>;
  readonly identities: () => Query<readonly Identity[]>;
  /** Every organisation the installation serves, each of which audits a change of the switch. */
  readonly organisations: () => Query<readonly string[]>;
  /** Deactivates these agents as an administrator's deactivation does, version and time included. */
  readonly deactivate: (ids: readonly string[], at: Date) => Query<void>;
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

/**
 * Turns service identities on, once the deployment has every API instance at a version that knows
 * them. Fails on a database without the switch.
 */
export const enableServiceIdentities = (store: ServiceSwitchStore, at: Date) =>
  Effect.gen(function* () {
    if (!(yield* store.available()))
      return yield* Effect.fail(new Error("This database has no service identity switch."));
    yield* store.set(true, at);
    yield* switched(store, true);
  });

/**
 * Turns service identities off before an older API may serve the database: the switch first, so that
 * enrolment, reactivation and key writes in progress finish before it or see it off; then every
 * service key is revoked and every service identity deactivated, each audited, in the same
 * transaction. Re-enabling needs new keys. A database without the switch has nothing to disable.
 */
export const disableServiceIdentities = (store: ServiceSwitchStore, at: Date) =>
  Effect.gen(function* () {
    if (!(yield* store.available())) return { available: false as const };
    yield* store.set(false, at);
    const identities = yield* store.identities();
    const active = identities.filter((identity) => identity.active);
    yield* store.deactivate(
      active.map(({ id }) => id),
      at,
    );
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
    yield* switched(store, false);
    return { available: true as const, deactivated: active.length, revoked: revoked.length };
  });
