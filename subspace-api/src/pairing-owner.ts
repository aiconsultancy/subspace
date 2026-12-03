import { Schema } from "effect";
import { type Database } from "./db";
import { onBackend } from "./db/selected";
import type {
  OrganisationLock,
  OwnerBootstrap,
  OwnerRequest,
} from "./stores/owner-bootstrap/contract";
import { ownerEditsPostgres } from "./stores/owner-bootstrap/postgres";
import {
  bootstrapOwnerWith,
  BootstrapRefused,
  ensureOrganisationWith,
  ensureOwnerWith,
} from "./stores/owner-bootstrap/policy";
import { bootstrapOwnerSqlite } from "./stores/owner-bootstrap/sqlite";

/**
 * The owner bootstrap command's work, on the API host (`scripts/pairing-owner.ts`): it creates a
 * pairing organisation and its first owner, or finds them again, and issues the owner an invite
 * (see `pairing-invites.ts`), auditing it all as an integration rather than a member. The shared
 * operations live in `stores/owner-bootstrap`. `bootstrapOwner` runs them on the selected
 * database in its own transaction; `ensureOrganisation` and `ensureOwner` are PostgreSQL entry
 * points for a caller's transaction.
 */

export { BootstrapRefused };
export type { OwnerBootstrap };

type Db = (typeof Database)["Service"];

export const PairingOrganisationId = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9.-]{0,62}$/u),
);

/** The bootstrap command's device flags as `OwnerBootstrap.devices`, or the refusal of their mix. */
export function deviceChoice(flags: {
  readonly reactivate?: boolean;
  readonly revokeDevices?: boolean;
  readonly keepDevices?: boolean;
}): OwnerBootstrap["devices"] {
  if (flags.keepDevices && flags.revokeDevices)
    throw new BootstrapRefused("Give --keep-devices or --revoke-devices, not both.");
  if (flags.keepDevices && !flags.reactivate)
    throw new BootstrapRefused("--keep-devices applies only with --reactivate.");
  return flags.revokeDevices ? "revoke" : flags.keepDevices ? "keep" : undefined;
}

/**
 * The pairing organisation's ID, created if it is new, and locked: `FOR NO KEY UPDATE` by default,
 * as every write to its members takes it, or `FOR UPDATE` for a transaction that will also write
 * initiatives (`lockInitiativeWrites`), so that it takes the stronger lock first and never
 * upgrades it while holding other rows.
 */
export const ensureOrganisation = (
  tx: Db,
  externalId: string,
  lock: OrganisationLock = "no key update",
) => ensureOrganisationWith(ownerEditsPostgres(tx), externalId, lock);

/**
 * The organisation's owner, its earliest administrator with a paired-only subject, created with
 * the request's name if there is none. A deactivated owner is never replaced, and is restored only
 * by `auth:owner` with `reactivate`. The caller holds the organisation lock acquired by
 * `ensureOrganisation` and attributes any new owner registration to its own CLI audit actor.
 */
export const ensureOwner = (tx: Db, organisationId: string, request: OwnerRequest) =>
  ensureOwnerWith(ownerEditsPostgres(tx), organisationId, request);

/**
 * Creates a pairing organisation and its first owner, an administrator who signs in only with
 * paired devices, or finds them again, and issues one invite that pairs a device of the owner.
 * Earlier pending invites of the owner are revoked, so only the newest one works; with `devices`
 * `revoke`, so are the owner's device credentials. With `reactivate`, a deactivated owner is
 * restored; if they have devices that were never revoked, `devices` must say what becomes of them.
 * Run from the root-only command on the API host.
 */
export const bootstrapOwner = (request: OwnerBootstrap) =>
  onBackend({
    postgres: (db) => db.transaction((tx) => bootstrapOwnerWith(ownerEditsPostgres(tx), request)),
    sqlite: (db, publish) => bootstrapOwnerSqlite(db, publish, request),
  });
