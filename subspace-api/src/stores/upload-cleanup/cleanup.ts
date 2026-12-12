import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { Storage, storageOperation, uploadObjectKey } from "../../storage";
import { pendingUploadCutoff } from "../uploads/query";
import type { UploadIdentity } from "../chat-uploads/contract";

type UploadCleanupStore = {
  readonly eligible: (
    expiration: Date,
    pendingCutoff: Date,
  ) => Effect.Effect<readonly UploadIdentity[], EffectDrizzleQueryError>;
  readonly claim: (
    row: UploadIdentity,
    expiration: Date,
    pendingCutoff: Date,
  ) => Effect.Effect<boolean, EffectDrizzleQueryError>;
  readonly markPurged: (row: UploadIdentity) => Effect.Effect<void, EffectDrizzleQueryError>;
};

export function purgeUploadsWith(metadata: UploadCleanupStore) {
  return Effect.gen(function* () {
    const store = yield* Storage;
    const expiration = new Date();
    const pendingCutoff = pendingUploadCutoff(expiration);
    const expired = yield* metadata.eligible(expiration, pendingCutoff);
    yield* Effect.forEach(
      expired,
      (row) =>
        Effect.gen(function* () {
          // The claim repeats eligibility, so a row finalised after listing is skipped. Only a
          // successful removal stamps purgedAt, so a failed one is retried on the next run.
          if (!(yield* metadata.claim(row, expiration, pendingCutoff))) return;
          yield* storageOperation(() => store.delete(uploadObjectKey(row)));
          yield* metadata.markPurged(row);
        }).pipe(
          Effect.catch(() => Effect.logWarning("An expired or deleted file could not be purged.")),
        ),
      { discard: true },
    );
  });
}
