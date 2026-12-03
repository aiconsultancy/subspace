import { and, eq, gt, isNull, ne, type SQL } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

type Invites = typeof postgres.pairingInvites | typeof sqlite.pairingInvites;

/**
 * A pairing invite that can still be redeemed at `now`: not redeemed, not revoked and not yet
 * expired. `now` is the database's clock as SQL, or an instant the column's codec binds.
 */
export function pendingInvite(invites: Invites, now: SQL | Date) {
  return and(isNull(invites.redeemedAt), isNull(invites.revokedAt), gt(invites.expiresAt, now));
}

/**
 * The pending invites a member issued for other people, which are revoked once they may no longer
 * issue them. Their own device's invites are left as they are.
 */
export function issuedPendingInvites(
  invites: Invites,
  member: { readonly id: string; readonly organisationId: string },
  now: SQL | Date,
) {
  return and(
    eq(invites.organisationId, member.organisationId),
    eq(invites.createdById, member.id),
    ne(invites.userId, member.id),
    pendingInvite(invites, now),
  );
}
