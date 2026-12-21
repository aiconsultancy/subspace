import { and, eq, gte, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];
import { apiInstances, epochMilliseconds, serviceAgents, users } from "../../db/sqlite-schema";
import type { InstanceStore } from "./policy";

/** SQLite serves one instance, whose heartbeat keeps its service identities' agent rows dormant. */
export function instanceStoreSqlite(db: SqliteTransaction): InstanceStore {
  return {
    beat: (id, compatibility, at) =>
      Effect.asVoid(
        db
          .insert(apiInstances)
          .values({ id: id.toLowerCase(), compatibility, seenAt: at })
          .onConflictDoUpdate({ target: apiInstances.id, set: { compatibility, seenAt: at } }),
      ),
    olderLive: (compatibility, since) =>
      db
        .select({ id: apiInstances.id })
        .from(apiInstances)
        .where(and(lt(apiInstances.compatibility, compatibility), gte(apiInstances.seenAt, since)))
        .limit(1)
        .pipe(Effect.map((rows) => rows.length > 0)),
    suspendServices: (at) =>
      db
        .update(serviceAgents)
        .set({ suspendedAt: at })
        .where(isNull(serviceAgents.suspendedAt))
        .returning({ id: serviceAgents.userId })
        .pipe(Effect.map((rows) => rows.length)),
    resumeServices: () =>
      db
        .update(serviceAgents)
        .set({ suspendedAt: null })
        .where(isNotNull(serviceAgents.suspendedAt))
        .returning({ id: serviceAgents.userId })
        .pipe(Effect.map((rows) => rows.length)),
    keepServicesDormant: () =>
      db
        .update(users)
        .set({ active: false, version: sql`${users.version} + 1`, updatedAt: epochMilliseconds })
        .where(
          and(
            eq(users.active, true),
            inArray(users.id, db.select({ id: serviceAgents.userId }).from(serviceAgents)),
          ),
        )
        .returning({ id: users.id })
        .pipe(Effect.map((rows) => rows.length)),
    forget: (before) =>
      Effect.asVoid(db.delete(apiInstances).where(lt(apiInstances.seenAt, before))),
  };
}
