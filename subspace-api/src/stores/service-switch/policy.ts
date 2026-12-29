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
   * Puts back a missing switch row, off, and says whether this transaction did. The insert ignores
   * a conflict, so a second `disable` repairing at the same time waits for the first and then finds
   * the row: only one repairs.
   */
  readonly repairRow: (at: Date) => Query<boolean>;
  /**
   * Whether the switch is on, locked FOR UPDATE to serialise disable commands. Read after
   * `repairRow`; absence after repair is an error.
   */
  readonly lockSwitch: () => Query<boolean | undefined>;
  /** Last committed retirement intent under the switch lock. */
  readonly receipt: () => Query<string | null | undefined>;
  /** Replace the receipt in the same transaction as revocation. */
  readonly recordRetirement: (id: string) => Query<void>;
  readonly turnOff: (at: Date) => Query<void>;
  /**
   * Locks every organisation (`lockOrganisations`), after the switch and before any agent or key:
   * these are the locks proposals, comments and agent changes take first, so `disable` neither
   * deadlocks with one in flight nor changes an agent between a version check and its write.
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

/** What `disable` did; `restoredSwitchRow` means this command put back a missing row. */
export interface ServiceSwitchDisabled {
  readonly available: true;
  readonly deactivated: number;
  readonly revoked: number;
  readonly restoredSwitchRow?: true;
}

/**
 * Turns service identities off before an older API may serve the database. It first puts back a
 * missing switch row, off, then locks the switch, so that enrolment, reactivation and key writes in
 * progress finish before it or see it off. When the switch is off, this command repaired nothing,
 * and no service identity is active or holds an unrevoked key, there is nothing to retire: it stops
 * there, holding no organisation. Otherwise it locks every organisation, turns the switch off, then
 * deactivates every active service identity and revokes every service key, auditing each change, in
 * the same transaction. Only a change of the switch is timestamped and audited, so a retry records
 * nothing new. Re-enabling needs new keys.
 *
 * The shortcut is safe while the switch is held off FOR UPDATE: the guarded operations see it off,
 * and the database refuses an older writer's reactivation or service key. A database without the
 * switch has nothing to disable.
 */
export const disableServiceIdentities = (store: ServiceSwitchStore, at: Date) =>
  Effect.gen(function* () {
    if (!(yield* store.available())) return { available: false as const };
    const repaired = yield* store.repairRow(at);
    const on = yield* store.lockSwitch();
    if (on === undefined)
      return yield* Effect.die(new Error("Service switch missing after repair"));
    return yield* disableLocked(store, at, on, repaired);
  });

const disableLocked = (store: ServiceSwitchStore, at: Date, on: boolean, repaired: boolean) =>
  Effect.gen(function* () {
    if (!on && !repaired) {
      const live = (yield* store.identities()).some(({ active }) => active);
      if (!live && (yield* store.activeKeys()) === 0)
        return { available: true, deactivated: 0, revoked: 0 } satisfies ServiceSwitchDisabled;
    }
    yield* store.lockOrganisations();
    if (on) yield* store.turnOff(at);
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
    if (on || repaired) yield* switchedOff(store);
    return {
      available: true,
      deactivated: active.length,
      revoked: revoked.length,
      ...(repaired ? { restoredSwitchRow: true as const } : {}),
    } satisfies ServiceSwitchDisabled;
  });

/**
 * Why the command must exit 1 for this result, or undefined: a missing switch row, which `status`
 * reports and `disable` repairs, is neither on nor retired.
 */
export const serviceSwitchFailure = (result: ServiceSwitchStatus | ServiceSwitchDisabled) =>
  ("enabled" in result && result.enabled === null) || "restoredSwitchRow" in result
    ? "the service identity switch row is missing"
    : undefined;

/** Called only under the deployment controller's lease, binding and optional pause fence.
 * The database serialises switch changes and records the exact intent with the revocations.
 * This receipt alone never proves that an old listener can start. */
const lockRetirement = (store: ServiceSwitchStore) =>
  Effect.gen(function* () {
    const on = (yield* store.available()) ? yield* store.lockSwitch() : undefined;
    if (on === undefined) return yield* Effect.fail("Missing identity switch");
    const receipt = yield* store.receipt();
    if (receipt === undefined || (receipt !== null && !/^[0-9a-f]{32}$/u.test(receipt)))
      return yield* Effect.fail("Invalid retirement state");
    return { on, receipt };
  });

const readLocked = (store: ServiceSwitchStore) =>
  Effect.gen(function* () {
    const status = yield* serviceSwitchStatus(store);
    const receipt = yield* store.receipt();
    if (!status.available || status.enabled === null || receipt === undefined)
      return yield* Effect.fail("Missing retirement state");
    return { ...status, receipt };
  });

export const retirementStatus = (store: ServiceSwitchStore) =>
  Effect.andThen(lockRetirement(store), () => readLocked(store));

export const retireServiceIdentities = (
  store: ServiceSwitchStore,
  id: string,
  previous: string | null,
  at: Date,
) =>
  Effect.gen(function* () {
    if (
      !/^[0-9a-f]{32}$/u.test(id) ||
      id === previous ||
      (previous !== null && !/^[0-9a-f]{32}$/u.test(previous))
    )
      return yield* Effect.fail("Invalid retirement intent");
    const start = yield* lockRetirement(store);
    if (start.receipt !== id) {
      if (start.receipt !== previous) return yield* Effect.fail("Retirement receipt changed");
      yield* disableLocked(store, at, start.on, false);
      yield* store.recordRetirement(id);
    }
    const result = yield* readLocked(store);
    if (
      result.receipt !== id ||
      result.enabled !== false ||
      result.active !== 0 ||
      result.activeKeys !== 0
    )
      return yield* Effect.fail("Retirement not confirmed");
    return result;
  });
