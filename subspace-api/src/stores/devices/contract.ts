import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { AuditActor, AuditFields } from "../audit/contract";
import type { CallerRecheck, PeopleLookup } from "../people/contract";
import type { agentCredentials } from "../../schema";

export type DeviceRow = typeof agentCredentials.$inferSelect;

/** A device with who issued the invite that paired it, and its headscale enrolment. */
export interface DeviceRecord {
  readonly device: DeviceRow;
  readonly invitedByUserId: string | null;
  readonly invitedByDeviceId: string | null;
  readonly headscaleKeyId: string | null;
  readonly headscaleRemovedAt: Date | null;
}

/** A pending invite a cascade revoked, with the device that issued it. */
export interface RevokedInvite {
  readonly id: string;
  readonly userId: string;
  readonly issuingDeviceId: string | null;
}

/** A device paired with an invite that a device in the cascade issued, as its row stands. */
export interface PairedDevice {
  readonly id: string;
  readonly revokedAt: Date | null;
  readonly issuingDeviceId: string | null;
}

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/** The device reads a listing and a revocation's re-read make. */
export interface DeviceReads {
  /** A person's devices, revoked ones included, newest first. */
  readonly devices: (organisationId: string, userId: string) => Query<readonly DeviceRecord[]>;
  readonly device: (credentialId: string) => Query<DeviceRecord | undefined>;
}

/**
 * The writes a revocation's cascade makes, each in the transaction its store opened. PostgreSQL
 * takes the row locks its statements name; SQLite's BEGIN IMMEDIATE serialises them.
 */
export interface DeviceCascade {
  readonly revokeNamed: (
    organisationId: string,
    ids: readonly string[],
    revokedById: string | null,
    now: Date,
  ) => Query<void>;
  readonly revokeInvites: (
    organisationId: string,
    issuers: readonly string[],
    now: Date,
  ) => Query<readonly RevokedInvite[]>;
  readonly pairedDevices: (
    organisationId: string,
    issuers: readonly string[],
  ) => Query<readonly PairedDevice[]>;
  readonly revokePaired: (
    id: string,
    revokedById: string | null,
    now: Date,
  ) => Query<Pick<DeviceRow, "userId" | "fingerprint">>;
}

/** The operations of a revocation, each run in the transaction its store opened. */
export interface DeviceEdits extends DeviceReads, DeviceCascade {
  readonly callerRecheck: CallerRecheck;
  readonly people: PeopleLookup;
  /** The person's device with this ID, under the transaction's lock: undefined when there is none. */
  readonly lockDevice: (
    organisationId: string,
    userId: string,
    credentialId: string,
  ) => Query<DeviceRow | undefined>;
  /** The time one cascade stamps on everything it revokes. */
  readonly now: (organisationId: string) => Query<Date>;
  readonly audit: (actor: AuditActor, fields: AuditFields) => Query<void>;
}

export interface DeviceStore {
  readonly people: PeopleLookup;
  readonly reads: DeviceReads;
  /** Runs the work in one transaction; PostgreSQL first takes the organisation's lock. */
  readonly transaction: <A, E>(
    work: (tx: DeviceEdits) => Effect.Effect<A, E>,
    organisationId: string,
  ) => Effect.Effect<A, E | SqlError | EffectDrizzleQueryError>;
}
