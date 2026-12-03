import { Database } from "./db";
import { onBackend } from "./db/selected";
import { type Member } from "./identity";
import { recordAuditPostgres } from "./stores/audit/postgres";
import type { MembershipRole } from "./stores/initiative-members/contract";
import {
  changeInitiativeMemberWith,
  listInitiativeMembersWith,
  membershipAudit,
  requireInitiativeAdministrator,
} from "./stores/initiative-members/policy";
import { rosterEditsPostgres, rosterStorePostgres } from "./stores/initiative-members/postgres";
import { rosterStoreSqlite } from "./stores/initiative-members/sqlite";

type Db = (typeof Database)["Service"];
type Page = { limit?: number; cursor?: string };

/** A human administrator, rechecked under the caller's PostgreSQL transaction. */
export function requireInitiativeAdmin(db: Db, member: Member) {
  return requireInitiativeAdministrator(rosterEditsPostgres(db), member);
}

/** Records one membership change in the caller's PostgreSQL transaction. */
export function recordInitiativeMembership(
  db: Db,
  member: Member,
  initiativeId: string,
  userId: string,
  from: MembershipRole | null,
  to: MembershipRole | null,
  version: number,
) {
  return recordAuditPostgres(db, member, membershipAudit(initiativeId, userId, from, to, version));
}

export function listInitiativeMembers(member: Member, initiativeId: string, query: Page) {
  return onBackend({
    postgres: (db) =>
      listInitiativeMembersWith(rosterStorePostgres(db), member, initiativeId, query),
    sqlite: (db, publish) =>
      listInitiativeMembersWith(rosterStoreSqlite(db, publish), member, initiativeId, query),
  });
}

export function changeInitiativeMember(
  member: Member,
  initiativeId: string,
  userId: string,
  version: number,
  role: MembershipRole | null,
) {
  return onBackend({
    postgres: (db) =>
      changeInitiativeMemberWith(
        rosterStorePostgres(db),
        member,
        initiativeId,
        userId,
        version,
        role,
      ),
    sqlite: (db, publish) =>
      changeInitiativeMemberWith(
        rosterStoreSqlite(db, publish),
        member,
        initiativeId,
        userId,
        version,
        role,
      ),
  });
}
