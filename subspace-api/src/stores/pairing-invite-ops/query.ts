import { and, eq, gt, isNull, ne, sql, type SQL } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

type Invites = typeof postgres.pairingInvites | typeof sqlite.pairingInvites;

export function pairingInviteQueries(tables: {
  organisations: typeof postgres.organisations | typeof sqlite.organisations;
  memberIdentities: typeof postgres.memberIdentities | typeof sqlite.memberIdentities;
  agentCredentials: typeof postgres.agentCredentials | typeof sqlite.agentCredentials;
  pairingInvites: Invites;
}) {
  const {
    organisations,
    memberIdentities: identities,
    agentCredentials: devices,
    pairingInvites: invites,
  } = tables;
  return {
    revokePending: (organisationId: string, userId: string, now: Date) =>
      sql`update ${invites}
          set ${sql.identifier(invites.revokedAt.name)} = ${sql.param(now, invites.revokedAt)}
          where ${and(
            eq(invites.organisationId, organisationId),
            eq(invites.userId, userId),
            pendingInvite(invites, now),
          )}
          returning ${invites.id}`,
    organisationProvider: (organisationId: string) =>
      sql`select ${organisations.provider} as provider from ${organisations}
          where ${eq(organisations.id, organisationId)}`,
    linkedAccount: (organisationId: string, userId: string, workosSignInDisabled: boolean) =>
      sql`select ${identities.id} from ${identities} where ${and(
        eq(identities.organisationId, organisationId),
        eq(identities.userId, userId),
        workosSignInDisabled ? ne(identities.provider, "workos") : undefined,
      )} limit 1`,
    activeDevice: (organisationId: string, userId: string) =>
      sql`select ${devices.id} from ${devices} where ${and(
        eq(devices.organisationId, organisationId),
        eq(devices.userId, userId),
        isNull(devices.revokedAt),
      )} limit 1`,
  };
}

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
