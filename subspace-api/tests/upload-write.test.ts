import { expect, test } from "bun:test";
import { Effect } from "effect";
import { Storage, storage, UNCERTAIN_WRITE_WINDOW } from "../src/storage";
import { writeReservedUploads } from "../src/upload-write";

test("a stalled source read is cancelled and releases its reservation", async () => {
  const identity = { id: crypto.randomUUID(), organisationId: crypto.randomUUID() };
  let aborted = false;
  let released = false;
  const loadBytes = Effect.tryPromise({
    try: (signal) =>
      new Promise<Uint8Array>((_, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(signal.reason);
          },
          { once: true },
        );
      }),
    catch: () => new Error("Source read aborted."),
  });
  const result = await Effect.runPromise(
    Effect.result(
      writeReservedUploads(
        Effect.succeed({
          kind: "reserved" as const,
          pending: [
            {
              row: {
                ...identity,
                writeLeaseUntil: new Date(Date.now() + UNCERTAIN_WRITE_WINDOW + 50),
              },
              loadBytes,
            },
          ],
          publish: Effect.die("A timed-out read must never publish"),
        }),
        {
          discard: () =>
            Effect.sync(() => {
              released = true;
              return false;
            }),
          acknowledge: () => Effect.void,
        },
        { finishOnDisconnect: true },
      ).pipe(Effect.provideService(Storage, storage({}))),
    ),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { status: 503 } });
  expect(aborted).toBe(true);
  expect(released).toBe(true);
}, 3_000);
