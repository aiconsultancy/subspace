import { Effect } from "effect";
import { revokeDevicesWith } from "../../device-revocation";
import { type Caller, confirmCallerWith, managedPersonWith } from "../../people";
import { problem } from "../../problems";
import type { DeviceStore } from "./contract";

/**
 * A person's devices as the request may list them: the caller's own for `/me`, else an
 * administrator's choice of a person of the organisation (see `managedPersonWith`).
 */
export function listDevicesWith(store: DeviceStore, caller: Caller, memberId: string | null) {
  return Effect.gen(function* () {
    const owner = yield* managedPersonWith(store.people, caller, memberId);
    return yield* store.reads.devices(caller.organisationId, owner);
  });
}

/**
 * Revokes one device of a person, and what it issued (see `revokeDevicesWith`), in one transaction
 * that first rechecks the caller under the organisation's lock, then reads the device and writes
 * the cascade and its audit at one time. Returns the device as it stands afterwards.
 */
export function revokeDeviceWith(
  store: DeviceStore,
  signedIn: Caller,
  memberId: string | null,
  credentialId: string,
) {
  return store.transaction(
    (tx) =>
      Effect.gen(function* () {
        const caller = yield* confirmCallerWith(tx.callerRecheck, signedIn);
        const owner = yield* managedPersonWith(tx.people, caller, memberId);
        const old = yield* tx.lockDevice(caller.organisationId, owner, credentialId);
        if (!old)
          return yield* Effect.fail(
            problem(404, "Device was not found. Use an ID from the member's devices."),
          );
        const now = yield* tx.now(caller.organisationId);
        yield* revokeDevicesWith(
          tx,
          {
            organisationId: caller.organisationId,
            memberId: caller.id,
            audit: (fields) => tx.audit(caller, fields),
          },
          [old],
          () =>
            owner === caller.id ? "Revoked one of their devices." : "Revoked a member's device.",
          now,
        );
        const row = yield* tx.device(old.id);
        return row!;
      }),
    signedIn.organisationId,
  );
}
