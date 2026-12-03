import { and, eq, inArray, isNull, type SQL } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { lockOrganisation } from "../../organisation-lock";
import { databaseNow } from "../../pairing-invites";
import { agentCredentials, pairingInvites } from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import { callerRecheckPostgres, peopleLookupPostgres } from "../people/postgres";
import { deviceRecordQuery } from "./queries";
import type {
  DeviceCascade,
  DeviceEdits,
  DeviceReads,
  DeviceRecord,
  DeviceStore,
} from "./contract";

type Reader = Pick<EffectPgDatabase, "select">;
const recordQuery = deviceRecordQuery(agentCredentials, pairingInvites);

/** Devices with who issued the invite that paired each one. */
const deviceRecords = (db: Reader, where: SQL | undefined) =>
  db
    .select(recordQuery.fields)
    .from(agentCredentials)
    .leftJoin(pairingInvites, recordQuery.inviteJoin)
    .where(where);

export function devicesReadsPostgres(db: Reader): DeviceReads {
  return {
    devices: (organisationId, userId) =>
      deviceRecords(db, recordQuery.owner(organisationId, userId)).orderBy(...recordQuery.order),
    device: (credentialId) =>
      Effect.map(
        deviceRecords(db, recordQuery.id(credentialId)),
        ([row]): DeviceRecord | undefined => row,
      ),
  };
}

/** The PostgreSQL cascade statements, in the transaction a revocation opened and locked. */
export function deviceCascadePostgres(tx: EffectPgDatabase): DeviceCascade {
  return {
    revokeNamed: (organisationId, ids, revokedById, now) =>
      Effect.asVoid(
        tx
          .update(agentCredentials)
          .set({ revokedAt: now, revokedById })
          .where(
            and(
              eq(agentCredentials.organisationId, organisationId),
              inArray(agentCredentials.id, [...ids]),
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
              eq(pairingInvites.organisationId, organisationId),
              inArray(pairingInvites.createdByCredentialId, [...issuers]),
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
            eq(pairingInvites.organisationId, organisationId),
            inArray(pairingInvites.createdByCredentialId, [...issuers]),
          ),
        )
        .for("update", { of: agentCredentials }),
    revokePaired: (id, revokedById, now) =>
      Effect.map(
        tx
          .update(agentCredentials)
          .set({ revokedAt: now, revokedById })
          .where(eq(agentCredentials.id, id))
          .returning(),
        ([row]) => row!,
      ),
  };
}

export function deviceEditsPostgres(tx: EffectPgDatabase): DeviceEdits {
  return {
    ...devicesReadsPostgres(tx),
    ...deviceCascadePostgres(tx),
    callerRecheck: callerRecheckPostgres(tx),
    people: peopleLookupPostgres(tx),
    lockDevice: (organisationId, userId, credentialId) =>
      Effect.map(
        tx
          .select()
          .from(agentCredentials)
          .where(and(recordQuery.owner(organisationId, userId), recordQuery.id(credentialId)))
          .for("update"),
        ([row]) => row,
      ),
    now: (organisationId) => databaseNow(tx, organisationId),
    audit: (actor, fields) => Effect.asVoid(recordAuditPostgres(tx, actor, fields)),
  };
}

export function deviceStorePostgres(db: EffectPgDatabase): DeviceStore {
  return {
    people: peopleLookupPostgres(db),
    reads: devicesReadsPostgres(db),
    transaction: (work, organisationId) =>
      db.transaction((tx) =>
        Effect.andThen(lockOrganisation(tx, organisationId), work(deviceEditsPostgres(tx))),
      ),
  };
}
