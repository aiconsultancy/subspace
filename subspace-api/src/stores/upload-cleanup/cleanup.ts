import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { Storage, storageOperation, uploadObjectKey } from "../../storage";
import { pendingUploadCutoff } from "../uploads/query";
import type { UploadIdentity } from "../chat-uploads/contract";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

export type UploadCleanup = {
  /** Discards a pending upload or updates the lease on a deleted upload still awaiting purge. */
  readonly discard: (row: UploadIdentity, leaseUntil: Date | null) => Query<boolean>;
  readonly acknowledge: (row: UploadIdentity, expiration: Date) => Query<void>;
};

type UploadCleanupStore = {
  readonly eligible: (expiration: Date, pendingCutoff: Date) => Query<readonly UploadIdentity[]>;
  readonly claim: (row: UploadIdentity, expiration: Date, pendingCutoff: Date) => Query<boolean>;
  readonly acknowledge: UploadCleanup["acknowledge"];
};

export const deleteUploadBlob = (row: UploadIdentity, acknowledge: Query<void>) =>
  Effect.flatMap(Storage, (store) =>
    storageOperation(() => store.delete(uploadObjectKey(row))).pipe(Effect.andThen(acknowledge)),
  );

export function purgeUploadsWith(metadata: UploadCleanupStore) {
  return Effect.gen(function* () {
    const expiration = new Date();
    const pendingCutoff = pendingUploadCutoff(expiration);
    const expired = yield* metadata.eligible(expiration, pendingCutoff);
    yield* Effect.forEach(
      expired,
      (row) =>
        Effect.gen(function* () {
          if (yield* metadata.claim(row, expiration, pendingCutoff)) {
            yield* deleteUploadBlob(row, metadata.acknowledge(row, expiration));
          }
        }).pipe(
          Effect.catch(() => Effect.logWarning("An expired or deleted file could not be purged.")),
        ),
      { discard: true },
    );
  });
}
