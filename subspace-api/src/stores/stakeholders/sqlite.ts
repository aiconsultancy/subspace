import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { sqliteReadSnapshot, type SqliteDatabase } from "../../db/sqlite";
import { initiativeStakeholders } from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type { NewStakeholder } from "../../initiative-contract";
import { activeApprovalUserSqlite } from "../approval-approvers/sqlite";
import { recordAuditSqlite } from "../audit/sqlite";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { readInitiativeInSqlite } from "../initiative-reads/sqlite";
import {
  changeStakeholderWith,
  getStakeholderWith,
  type StakeholderChange,
  type StakeholderReads,
  type StakeholderStore,
} from "./policy";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUIDs; PostgreSQL compares them without regard to case.
const canonical = (id: string) => id.toLowerCase();
const canonicalUser = (userId: string | null | undefined) =>
  userId == null ? userId : canonical(userId);

function whereContact(organisationId: string, initiativeId: string, id: string) {
  return and(
    eq(initiativeStakeholders.organisationId, canonical(organisationId)),
    eq(initiativeStakeholders.initiativeId, canonical(initiativeId)),
    eq(initiativeStakeholders.id, canonical(id)),
  );
}

function stakeholderReadsSqlite(tx: SqliteTransaction, member: Member): StakeholderReads {
  return {
    visible: (initiativeId) => readInitiativeInSqlite(tx, member, initiativeId),
    find: (initiativeId, id) =>
      tx
        .select()
        .from(initiativeStakeholders)
        .where(whereContact(member.organisationId, initiativeId, id))
        .pipe(Effect.map(([row]) => row)),
  };
}

/**
 * The bound SQLite stakeholder store. The caller's BEGIN IMMEDIATE transaction holds the write lock
 * from its first read, so `lock` has nothing further to take.
 */
export function stakeholderStoreSqlite(tx: SqliteTransaction, member: Member): StakeholderStore {
  const org = member.organisationId;
  const creation = (input: typeof NewStakeholder.Type) => ({
    ...input,
    userId: canonicalUser(input.userId),
  });
  return {
    ...stakeholderReadsSqlite(tx, member),
    lock: () => Effect.void,
    requireAdmin: () => sqliteInitiativeAuthorisation(tx).requireAdmin(member),
    activeHuman: (userId) => activeApprovalUserSqlite(tx, member, userId),
    remove: (initiativeId, id) =>
      tx
        .delete(initiativeStakeholders)
        .where(whereContact(org, initiativeId, id))
        .pipe(Effect.asVoid),
    create: (initiativeId, input) =>
      tx
        .insert(initiativeStakeholders)
        .values({
          ...creation(input),
          initiativeId: canonical(initiativeId),
          organisationId: canonical(org),
        })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    edit: (initiativeId, id, input) =>
      tx
        .update(initiativeStakeholders)
        .set({ ...input, userId: canonicalUser(input.userId) })
        .where(whereContact(org, initiativeId, id))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    audit: (fields) => recordAuditSqlite(tx, member, fields).pipe(Effect.asVoid),
  };
}

export const getStakeholderSqlite = (
  db: SqliteDatabase,
  member: Member,
  initiativeId: string,
  id: string,
) =>
  sqliteReadSnapshot(
    db.transaction((tx) =>
      getStakeholderWith(stakeholderReadsSqlite(tx, member), initiativeId, id),
    ),
  );

export const changeStakeholderSqlite = (
  db: SqliteDatabase,
  member: Member,
  initiativeId: string,
  change: StakeholderChange,
) =>
  db.transaction((tx) =>
    changeStakeholderWith(stakeholderStoreSqlite(tx, member), member, initiativeId, change),
  );
