import { mintOneTimeToken, readOneTimeToken } from "../../one-time-tokens";

export const pairingInvitePrefix = "spair1.";
export const defaultInviteLifetime = 3600;
export const minInviteLifetime = 300;
export const maxInviteLifetime = 24 * 3600;

/** A new invite for the row `id`, and the hash to store. */
export const mintPairingInvite = (id: string) => mintOneTimeToken(pairingInvitePrefix, id);

/** The row ID an invite names and its hash, if it has an invite's shape. */
export const readPairingInvite = (invite: string) => readOneTimeToken(pairingInvitePrefix, invite);
