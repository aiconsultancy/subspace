import { Effect, Exit } from "effect";
import {
  Storage,
  storageOperation,
  UNCERTAIN_WRITE_WINDOW,
  uploadObjectKey,
  uploadWriteDeadline,
} from "./storage";
import type { UploadRow } from "./stores/chat-uploads/contract";
import { deleteUploadBlob, type UploadCleanup } from "./stores/upload-cleanup/cleanup";

type ReservedUpload<E, R> = {
  readonly row: Pick<UploadRow, "id" | "organisationId" | "writeLeaseUntil">;
  readonly loadBytes: Effect.Effect<Uint8Array, E, R>;
};

/** Owns the reservation, writes blobs outside the transaction, then publishes them together. */
export function writeReservedUploads<
  A,
  E,
  R,
  ReserveError,
  ReserveServices,
  PublishError,
  PublishServices,
>(
  reserve: Effect.Effect<
    {
      readonly pending: readonly ReservedUpload<E, R>[];
      readonly publish: Effect.Effect<A, PublishError, PublishServices>;
    },
    ReserveError,
    ReserveServices
  >,
  cleanup: UploadCleanup,
  { finishOnDisconnect = false }: { finishOnDisconnect?: boolean } = {},
) {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const { pending, publish } = yield* reserve;
      let uncertainWrite: { id: string; leaseUntil: Date } | undefined;
      const save = Effect.gen(function* () {
        const store = yield* Storage;
        for (const { row, loadBytes } of pending) {
          const bytes = yield* loadBytes;
          if (!row.writeLeaseUntil)
            return yield* Effect.fail(new Error("Missing upload write lease."));
          const deadline = uploadWriteDeadline(row.writeLeaseUntil);
          // Record the PUT outcome before restoring interruption.
          yield* storageOperation(() => store.put(uploadObjectKey(row), bytes, deadline)).pipe(
            Effect.orElseSucceed(() => "unknown" as const),
            Effect.flatMap((outcome) => {
              if (outcome === "written") return Effect.void;
              if (outcome === "unknown")
                uncertainWrite = {
                  id: row.id,
                  leaseUntil: new Date(Date.now() + UNCERTAIN_WRITE_WINDOW),
                };
              return Effect.fail(new Error("Object storage operation failed"));
            }),
            Effect.uninterruptible,
          );
        }
        return yield* publish;
      });
      return yield* (finishOnDisconnect ? save : restore(save)).pipe(
        Effect.onExit((exit) => {
          if (Exit.isSuccess(exit)) return Effect.void;
          return Effect.forEach(
            pending,
            ({ row }) =>
              Effect.gen(function* () {
                const leaseUntil = uncertainWrite?.id === row.id ? uncertainWrite.leaseUntil : null;
                const expiration = new Date();
                const deleted = yield* cleanup.discard(row, leaseUntil);
                if (deleted && leaseUntil === null)
                  yield* deleteUploadBlob(row, cleanup.acknowledge(row, expiration));
              }).pipe(
                Effect.catch(() => Effect.logWarning("An unpublished blob could not be removed.")),
              ),
            { discard: true },
          );
        }),
      );
    }),
  );
}
