import { type Database } from "./db";
import { pairingInvites, users } from "./schema";
import {
  insertPairedPersonWith,
  issueInviteWith,
  issuerRefusalWith,
  signsInWith,
  type InviteValues,
  type PairedPerson,
} from "./stores/pairing-invite-ops/policy";
import { pairingInviteEditsPostgres } from "./stores/pairing-invite-ops/postgres";

/**
 * Pairing invites, and the people they are issued for: the one sequence that the owner bootstrap
 * command on the API host (`pairing-owner.ts`) and the API's invite routes both follow. Each
 * creates a paired-only person with `insertPairedPerson` if it needs one, issues the invite with
 * `issueInvite`, and records the audit fields these return as its own actor: the host command as
 * an integration, the routes as the member who asked. A device redeems the invite in
 * `pairing.ts`. An invite is `spair1.` and the unpadded base64url encoding of 48 bytes, its 16-byte
 * ID and 32 random bytes; only the SHA-256 of the whole text is stored.
 *
 * The operations are shared with SQLite in `stores/pairing-invite-ops`. The functions here run them
 * in a PostgreSQL transaction that the caller has opened and locked.
 */
export {
  defaultInviteLifetime,
  maxInviteLifetime,
  minInviteLifetime,
  mintPairingInvite,
  pairingInvitePrefix,
  readPairingInvite,
} from "./stores/pairing-invite-ops/protocol";
export {
  inviteCreated,
  inviteReplaced,
  issuerWithdrawal,
} from "./stores/pairing-invite-ops/policy";

type Db = (typeof Database)["Service"];

/**
 * Creates a person of the organisation who signs in only with paired devices until they link a
 * provider account, with a username allocated from their name and e-mail. Returns the row and
 * the audit fields of their registration, with `summary`, for the caller to record as its actor.
 */
export const insertPairedPerson = (tx: Db, person: PairedPerson) =>
  insertPairedPersonWith(pairingInviteEditsPostgres(tx), person);

/** The database's clock, read in `tx` once it holds the organisation's lock. */
export const databaseNow = (tx: Db, organisationId: string) =>
  pairingInviteEditsPostgres(tx).now(organisationId);

/**
 * Issues a pairing invite for a person, in a transaction that holds the organisation's lock, and
 * revokes the person's earlier pending invites, so that only the newest one works. `now`, by
 * default the database's clock, which redemption judges expiry by, dates both. Returns the
 * invite's row, its text, which is shown once, and the revoked invites' IDs, for the caller to
 * audit.
 */
export const issueInvite = (tx: Db, values: InviteValues) =>
  issueInviteWith(pairingInviteEditsPostgres(tx), values);

/**
 * Whether a person already signs in some way: with a provider account, registered or linked, or
 * with a device that was never revoked. Such a person pairs a further device from one they have.
 */
export const signsIn = (tx: Db, person: typeof users.$inferSelect, workosSignInDisabled: boolean) =>
  signsInWith(pairingInviteEditsPostgres(tx), person, workosSignInDisabled);

/**
 * `issuerWithdrawal` for an invite at redemption, reading its issuing device and its issuer, whose
 * row it shares, in the transaction that holds the organisation's lock and the invite's row.
 */
export const issuerRefusal = (
  tx: Db,
  invite: typeof pairingInvites.$inferSelect,
  entraAdminRole: string | null,
) => issuerRefusalWith(pairingInviteEditsPostgres(tx), invite, entraAdminRole);
