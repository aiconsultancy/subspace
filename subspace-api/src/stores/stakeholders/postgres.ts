import { and, eq } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { activeApprovalUser } from "../../approval-approvers";
import type { Member } from "../../identity";
import { requireScopedAdmin } from "../../initiative-policy";
import { lockInitiativeWrites } from "../../organisation-lock";
import { initiativeStakeholders } from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import { readInitiativeInPostgres } from "../initiative-reads/postgres";
import {
  changeStakeholderWith,
  getStakeholderWith,
  type StakeholderChange,
  type StakeholderReads,
  type StakeholderStore,
} from "./policy";

const repeatableRead = { isolationLevel: "repeatable read", accessMode: "read only" } as const;

function stakeholderScope(member: Member, initiativeId: string, id: string) {
  return and(
    eq(initiativeStakeholders.organisationId, member.organisationId),
    eq(initiativeStakeholders.initiativeId, initiativeId),
    eq(initiativeStakeholders.id, id),
  );
}

function stakeholderReadsPostgres(db: EffectPgDatabase, member: Member): StakeholderReads {
  return {
    visible: (initiativeId) => readInitiativeInPostgres(db, member, initiativeId),
    find: (initiativeId, id) =>
      db
        .select()
        .from(initiativeStakeholders)
        .where(stakeholderScope(member, initiativeId, id))
        .pipe(Effect.map(([row]) => row)),
  };
}

/** The bound PostgreSQL stakeholder store, whose writes run in the caller's transaction. */
export function stakeholderStorePostgres(db: EffectPgDatabase, member: Member): StakeholderStore {
  return {
    ...stakeholderReadsPostgres(db, member),
    lock: () => lockInitiativeWrites(db, member.organisationId).pipe(Effect.asVoid),
    requireAdmin: () => requireScopedAdmin(db, member),
    activeHuman: (userId) => activeApprovalUser(db, member, userId),
    remove: (initiativeId, id) =>
      db
        .delete(initiativeStakeholders)
        .where(stakeholderScope(member, initiativeId, id))
        .pipe(Effect.asVoid),
    create: (initiativeId, input) =>
      db
        .insert(initiativeStakeholders)
        .values({ ...input, initiativeId, organisationId: member.organisationId })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    edit: (initiativeId, id, input) =>
      db
        .update(initiativeStakeholders)
        .set(input)
        .where(stakeholderScope(member, initiativeId, id))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    audit: (fields) => recordAuditPostgres(db, member, fields).pipe(Effect.asVoid),
  };
}

export const getStakeholderPostgres = (
  db: EffectPgDatabase,
  member: Member,
  initiativeId: string,
  id: string,
) =>
  db.transaction(
    (tx) => getStakeholderWith(stakeholderReadsPostgres(tx, member), initiativeId, id),
    repeatableRead,
  );

export const changeStakeholderPostgres = (
  db: EffectPgDatabase,
  member: Member,
  initiativeId: string,
  change: StakeholderChange,
) =>
  db.transaction((tx) =>
    changeStakeholderWith(stakeholderStorePostgres(tx, member), member, initiativeId, change),
  );
