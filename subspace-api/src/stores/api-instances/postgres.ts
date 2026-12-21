import { and, gte, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { apiInstances, serviceAgents, users } from "../../schema";
import type { InstanceStore } from "./policy";

export function instanceStorePostgres(db: EffectPgDatabase): InstanceStore {
  return {
    beat: (id, compatibility, at) =>
      Effect.asVoid(
        db
          .insert(apiInstances)
          .values({ id, compatibility, seenAt: at })
          .onConflictDoUpdate({ target: apiInstances.id, set: { compatibility, seenAt: at } }),
      ),
    olderLive: (compatibility, since) =>
      Effect.map(
        db
          .select({ id: apiInstances.id })
          .from(apiInstances)
          .where(
            and(lt(apiInstances.compatibility, compatibility), gte(apiInstances.seenAt, since)),
          )
          .limit(1),
        (rows) => rows.length > 0,
      ),
    suspendServices: (at) =>
      Effect.map(
        db
          .update(serviceAgents)
          .set({ suspendedAt: at })
          .where(isNull(serviceAgents.suspendedAt))
          .returning({ id: serviceAgents.userId }),
        (rows) => rows.length,
      ),
    resumeServices: () =>
      Effect.map(
        db
          .update(serviceAgents)
          .set({ suspendedAt: null })
          .where(isNotNull(serviceAgents.suspendedAt))
          .returning({ id: serviceAgents.userId }),
        (rows) => rows.length,
      ),
    keepServicesDormant: () =>
      Effect.map(
        db
          .update(users)
          .set({ active: false, version: sql`${users.version} + 1`, updatedAt: sql`now()` })
          .where(
            and(
              sql`${users.active}`,
              inArray(users.id, db.select({ id: serviceAgents.userId }).from(serviceAgents)),
            ),
          )
          .returning({ id: users.id }),
        (rows) => rows.length,
      ),
    forget: (before) =>
      Effect.asVoid(db.delete(apiInstances).where(lt(apiInstances.seenAt, before))),
  };
}
