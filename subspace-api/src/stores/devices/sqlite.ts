import { and, asc, desc, eq, inArray, isNull, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { agentCredentials, pairingInvites } from "../../db/sqlite-schema";
import { recordAuditSqlite } from "../audit/sqlite";
import { callerRecheckSqlite, peopleLookupSqlite } from "../people/sqlite";
import type {
  DeviceCascade,
  DeviceEdits,
  DeviceReads,
  DeviceRecord,
  DeviceStore,
} from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];
type Reader = Pick<SqliteDatabase, "select">;

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/** Devices with who issued the invite that paired each one. */
const deviceRecords = (db: Reader, where: SQL | undefined) =>
  db
    .select({
      device: agentCredentials,
      invitedByUserId: pairingInvites.createdById,
      invitedByDeviceId: pairingInvites.createdByCredentialId,
      headscaleKeyId: pairingInvites.headscaleKeyId,
      headscaleRemovedAt: pairingInvites.headscaleRemovedAt,
    })
    .from(agentCredentials)
    .leftJoin(pairingInvites, eq(agentCredentials.pairingInviteId, pairingInvites.id))
    .where(where);

export function devicesReadsSqlite(db: Reader): DeviceReads {
  return {
    devices: (organisationId, userId) =>
      deviceRecords(
        db,
        and(
          eq(agentCredentials.organisationId, canonical(organisationId)),
          eq(agentCredentials.userId, canonical(userId)),
        ),
      ).orderBy(desc(agentCredentials.createdAt), asc(agentCredentials.id)),
    device: (credentialId) =>
      Effect.map(
        deviceRecords(db, eq(agentCredentials.id, canonical(credentialId))),
        ([row]): DeviceRecord | undefined => row,
      ),
  };
}

/** The SQLite cascade statements, in the BEGIN IMMEDIATE transaction a revocation opened. */
export function deviceCascadeSqlite(tx: SqliteTransaction): DeviceCascade {
  return {
    revokeNamed: (organisationId, ids, revokedById, now) =>
      Effect.asVoid(
        tx
          .update(agentCredentials)
          .set({ revokedAt: now, revokedById: revokedById && canonical(revokedById) })
          .where(
            and(
              eq(agentCredentials.organisationId, canonical(organisationId)),
              inArray(agentCredentials.id, ids.map(canonical)),
            ),
          ),
      ),
    revokeInvites: (organisationId, issuers, now) =>
      Effect.map(
        tx
          .update(pairingInvites)
          .set({ revokedAt: now })
          .where(
            and(
              eq(pairingInvites.organisationId, canonical(organisationId)),
              inArray(pairingInvites.createdByCredentialId, issuers.map(canonical)),
              isNull(pairingInvites.redeemedAt),
              isNull(pairingInvites.revokedAt),
            ),
          )
          .returning(),
        (rows) =>
          rows.map((row) => ({
            id: row.id,
            userId: row.userId,
            issuingDeviceId: row.createdByCredentialId,
          })),
      ),
    pairedDevices: (organisationId, issuers) =>
      tx
        .select({
          id: agentCredentials.id,
          revokedAt: agentCredentials.revokedAt,
          issuingDeviceId: pairingInvites.createdByCredentialId,
        })
        .from(agentCredentials)
        .innerJoin(pairingInvites, eq(agentCredentials.pairingInviteId, pairingInvites.id))
        .where(
          and(
            eq(pairingInvites.organisationId, canonical(organisationId)),
            inArray(pairingInvites.createdByCredentialId, issuers.map(canonical)),
          ),
        ),
    revokePaired: (id, revokedById, now) =>
      Effect.map(
        tx
          .update(agentCredentials)
          .set({ revokedAt: now, revokedById: revokedById && canonical(revokedById) })
          .where(eq(agentCredentials.id, canonical(id)))
          .returning(),
        ([row]) => row!,
      ),
  };
}

/**
 * The revocation's reads and writes, inside one BEGIN IMMEDIATE transaction. That lock serialises
 * the caller recheck, the device read and the cascade with other writers, so the device needs no
 * row lock of its own.
 */
export function deviceEditsSqlite(tx: SqliteTransaction): DeviceEdits {
  return {
    ...devicesReadsSqlite(tx),
    ...deviceCascadeSqlite(tx),
    callerRecheck: callerRecheckSqlite(tx),
    people: peopleLookupSqlite(tx),
    lockDevice: (organisationId, userId, credentialId) =>
      Effect.map(
        tx
          .select()
          .from(agentCredentials)
          .where(
            and(
              eq(agentCredentials.organisationId, canonical(organisationId)),
              eq(agentCredentials.userId, canonical(userId)),
              eq(agentCredentials.id, canonical(credentialId)),
            ),
          ),
        ([row]) => row,
      ),
    now: () => Effect.sync(() => new Date()),
    audit: (actor, fields) => Effect.asVoid(recordAuditSqlite(tx, actor, fields)),
  };
}

export function deviceStoreSqlite(db: SqliteDatabase): DeviceStore {
  return {
    people: peopleLookupSqlite(db),
    reads: devicesReadsSqlite(db),
    transaction: (work) => db.transaction((tx) => work(deviceEditsSqlite(tx))),
  };
}
