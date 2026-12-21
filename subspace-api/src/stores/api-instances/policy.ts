import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/**
 * The compatibility level of this build: 1 is the first that understands service identities. An
 * instance whose heartbeat records a lower level is older than they need.
 */
export const instanceCompatibility = 1;
/** How often an instance records its heartbeat. */
export const heartbeatSeconds = 30;
/** A heartbeat older than two intervals is a dead instance's, and no longer counts. */
export const heartbeatLifetimeMs = 2 * heartbeatSeconds * 1000;

/** The operations of one heartbeat, each implemented natively by a backend. */
export interface InstanceStore {
  readonly beat: (id: string, compatibility: number, at: Date) => Query<void>;
  /** Whether an instance seen since `since` records a level below `compatibility`. */
  readonly olderLive: (compatibility: number, since: Date) => Query<boolean>;
  /** Suspends every service identity not already suspended, and returns how many it suspended. */
  readonly suspendServices: (at: Date) => Query<number>;
  /** Lifts the API's own suspensions, never an administrator's deactivation. */
  readonly resumeServices: () => Query<number>;
  /**
   * Deactivates again the agent row of any service identity that an older API reactivated, so
   * that no older API serves it.
   */
  readonly keepServicesDormant: () => Query<number>;
  readonly forget: (before: Date) => Query<void>;
}

/** Whether an instance older than service identities is live: enrolment waits for it to go. */
export const olderInstanceLive = (store: Pick<InstanceStore, "olderLive">, now: Date) =>
  store.olderLive(instanceCompatibility, new Date(now.getTime() - heartbeatLifetimeMs));

/**
 * One heartbeat of this instance. While an older live instance has recorded a heartbeat, every
 * service identity is suspended, and the suspensions are lifted once none has for a lifetime;
 * an administrator's deactivation is never lifted. Instances from before this check record no
 * heartbeat at all: they never serve a service identity because its agent row stays deactivated,
 * which this also restores if one of them reactivated it.
 */
export const heartbeatWith = (store: InstanceStore, id: string, now: Date) =>
  Effect.gen(function* () {
    yield* store.beat(id, instanceCompatibility, now);
    const since = new Date(now.getTime() - heartbeatLifetimeMs);
    const older = yield* store.olderLive(instanceCompatibility, since);
    const changed = older ? yield* store.suspendServices(now) : yield* store.resumeServices();
    const restored = yield* store.keepServicesDormant();
    yield* store.forget(since);
    if (changed)
      yield* Effect.logWarning(
        older
          ? "Suspended service identities while an older API instance is live."
          : "Resumed service identities: no older API instance is live.",
        { count: changed },
      );
    if (restored)
      yield* Effect.logWarning("Deactivated again service identities an older API reactivated.", {
        count: restored,
      });
    return { older, changed, restored };
  });
