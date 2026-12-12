# Pairing

Requirement coverage: REQ-02, REQ-04, REQ-09 and REQ-12.

## Core bridge

The device-key bridge creates a P-256 key in the Secure Enclave (in the
Keychain on the simulator), and passes only the public key and signatures to
Rust. Signing is synchronous and runs on the core's blocking pool. Cancelling a
call through the Swift cancellation adapter returns without waiting for a
signature already in progress; generated UniFFI calls must not be used directly
by app code because their async glue does not observe Swift cancellation.
At most four blocking operations run at once; a cancelled operation that has
not started is skipped. Security framework calls already in flight have no
enforced deadline. Route values are not exposed through the FFI yet.

`PairingApi` and the Swift `pairingProfile`, `pairingRedeem` and
`pairingConfirm` wrappers make single-attempt requests. Each reply contains the
API's `Date` header when present, plus a typed outcome. `PairingApi.forOrigin`
builds the client from an HTTPS API origin and optional root pin: a link's, or
a stored identity's for its signed `GET /api/v1/me` checks. The client carries no
invite: redemption receives the opaque `PairingSecrets` separately and checks
that it names the same API and trust pin. A cancelled redemption may still have
committed, so the pending identity is kept and confirmed. The Rust core does not
retry or manage the lifecycle budget; `PairingModel` does.

## Architecture

- `PairingService` (`Subspace/Pairing/PairingService.swift`) is a thin
  adapter over the core's single-attempt calls: reading the device token
  profile, managing the P-256 device key, redeeming (no result beyond the
  outcome), confirming with `GET /api/v1/me` (user ID and display name only),
  and unpairing. `ParsedPairingLink` wraps the core `PairingLink` returned by
  `parsePairingLink`; certificate failures are the core's missing root and
  root mismatch, and anything else that stops a connection is a network
  failure. `FakePairingService` drives unit tests,
  previews and simulator smoke tests with scripted outcomes.
- `CorePairingService` (`Subspace/Pairing/CorePairingService.swift`) is the
  production service, wired in `AppEnvironment.live()`. It builds a
  `PairingApi` from the link's origin and pin (or the stored identity's), and
  keeps device keys in a `DeviceKeyVault`: `SecureEnclaveKeyVault` creates them
  in the Secure Enclave, or in the Keychain on the simulator. A key reference is
  `subspace.device.<UUID>`, and its Keychain application tag is the reference's
  UTF-8 bytes (`DeviceKey.tag(forReference:)`); every service that signs as the
  paired identity loads its key with that tag. A key whose certificate fails or
  whose creation is cancelled is deleted before `createDeviceKey` throws.
- The service maps the core's outcomes for the model: a refusal is a definite
  refusal, `pairing-invite-unusable` and `device-revoked` keep their meaning,
  and only the missing root and root mismatch are certificate errors. A proxy
  challenge, any other transport failure and a link mismatch (nothing was sent)
  are unknown. A `GET /api/v1/me` 401 is `unauthorisedWithCheckedToken` only
  when the `Date` header shows the device clock agreed with the API's: at most
  5 seconds ahead (the API's tolerance for a token's issue time) and less than
  60 seconds behind (the token lives 120 seconds). Without a strict IMF-fixdate
  header, or when the device clock stepped back during the call, it stays a
  plain 401.
- The model checks a confirmed identity with a signed `GET /api/v1/me` on
  launch, on a return to the foreground and after a storage retry succeeds.
  Only its `device-revoked` answer removes the identity, its keys and any
  pending attempt and returns to pairing; every other answer keeps them.
  Channels and Issues call `checkConfirmedIdentity()` when they see a
  revocation rather than wiping by itself; Channels reports through the
  [app session](architecture.md#app-session). Requests that arrive during a
  check share it, with one follow-up check. The app session follows every state
  change at once, not when SwiftUI next reports one, so a wipe in the
  background stops Channels, and a return to the foreground never reconnects a
  cleared identity. The core has no call yet that revokes the
  current device, so **Unpair** removes local data and asks the member to
  revoke the device from Desktop.
- The fake service, the in-memory store and vault, the scripted core client and
  the fixture pasteboard exist only in Debug builds; `FixtureEnvironment`
  (`--uitesting-fixture`) wires them for smoke, acceptance and capture tests.
  `PairingFixture` selects a scenario from `SUBSPACE_PAIRING_FIXTURE`
  (`slow-profile`, `recovery`, `certificate`, `paired`, `paired-refusing`,
  `paired-pending` or `storage-error`; unpaired by default) against the
  fictional `api.example.test`. The `core-*` scenarios in `PairingCoreFixture`
  (`core-used-invite`, `core-missing-root`, `core-lost-response`,
  `core-early-me-401`, `core-resume-pending` and `core-revoked`) run
  `CorePairingService` over a scripted `PairingApi` and software keys.
- The build and test targets sign simulator builds ad hoc
  (`CODE_SIGN_IDENTITY=-`), which gives the app a Keychain identity: the live
  app reads its device-only store and reaches pairing instead of failing closed
  with the storage error. Unit tests still use the in-memory vault. Secure
  Enclave keys, their deletion and live pairing
  against a deployment need a signed build on a device (task 14); simulator
  keys are software keys in the Keychain, not Secure Enclave keys.
- `PairingIdentityStore` (`Subspace/Pairing/PairingIdentityStore.swift`) wraps
  device-only Keychain storage (`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`)
  for the confirmed identity, the pending record (the pending identity and its
  raw pairing link in one item) and abandoned key references, with
  `InMemoryPairingIdentityStore` for tests and previews.
- `PairingModel` (`Subspace/Pairing/PairingModel.swift`) owns the `@Observable`
  pairing state machine with injected wall and monotonic clocks. The
  redemption and confirmation loop is in `PairingModel+Reconcile.swift`;
  pending revocation, Unpair and verified cleanup are in
  `PairingModel+Cleanup.swift`.
- `PairingView` and `PairingQRScannerView` present adaptive iPhone and iPad
  flows for opening `subspace://pair#…` links via system URL handling, an
  in-app VisionKit QR scanner, and Paste link. The scanner checks support, then camera
  authorisation (asking when undetermined, explaining when denied or
  restricted), and availability only once authorised. It starts scanning once
  on screen, reports a camera that cannot start, and stays open with a hint for
  a QR code that is not a pairing link.
- `SettingsView` (`Subspace/Settings/SettingsView.swift`) displays the paired
  member and deployment details and offers **Unpair**.

## Security and lifecycle rules

- `ParsedPairingLink` and `PendingPairingRecord` redact the link and its
  secrets from `description`, `debugDescription` and `dump`.
- Without a pinned root the core cannot tell an untrusted chain from a network
  failure, so a failed first request carries the install-and-trust advice.
- A link opened from outside the app shows its full destination origin,
  including any port, and waits for an in-app **Pair** tap. Any link asks to **Replace** while the store holds a
  confirmed identity, whatever the screen shows (an unreadable record counts as
  present); the prompt passes the link it showed straight to the model. A
  replacement that ends with an unusable invite returns to the stored identity.
  A replacement's failure notice shows above the paired shell until dismissed.
- Links whose expiry is implausibly far ahead (the core's `isPlausible`, the
  rule Desktop uses) are refused, and every expiry conversion is clamped so no
  link value can trap.
- Links expired by more than 5 minutes on the device clock are refused before
  any request and store nothing. Links with a Headscale key are refused until
  embedded network support lands.
- One attempt runs at a time. Opening a link reserves the attempt before its
  first request, so a second link, launch restoration or **Check again** cannot
  start beside it; Unpair and cancelling stop it. The retry loop redeems and
  confirms only with the link in its own pending record.
- The device-clock expiry check runs again when an approved link reaches its
  first request. While the profile is fetched, the screen shows the time left
  on the link, ending at whichever of the monotonic and wall-clock deadlines
  comes first, and offers **Cancel**.
- A pending record or confirmed identity that cannot be read is never treated
  as absent: the app shows a storage error with **Try again** and starts no new
  attempt that might overwrite it. A confirmation that cannot read the current
  identity stays unresolved instead of saving over it.
- A pending pairing that cannot be resolved can be left. The confirming card
  offers **Stop**; the unresolved card offers **Check again** and, behind a
  confirmation, REQ-04's administrator-confirmed path ("An administrator
  confirmed: use a new link"). That lists the pending key as abandoned (deleted
  once a later pairing is confirmed), concludes and deletes the record, and
  returns to the unpaired screen or the paired shell.
- While a replacement is pending, the paired shell, Settings and **Unpair**
  stay reachable: the pairing screen offers **Back to app**, and the shell shows
  a pending banner with **View**.
- Pending identities are saved in device-only Keychain storage before
  redemption and survive restarts. Redemption retries and confirmation share a
  15-minute monotonic budget (reset on launch or **Check again**), checked before
  every request. An unknown redemption answer shares the loop's tail: confirm
  with `GET /api/v1/me`, then back off and retry the same invite and key.
- After `GET /api/v1/me` succeeds, the confirmed identity is saved before the
  pending record or any earlier key is deleted. If that save fails, the app
  keeps the pending identity, says so and offers **Check again**.
- Once an attempt is confirmed, abandoned or revoked, its pending record is
  marked with that conclusion, its raw link is scrubbed, and it is then
  deleted. The mark, the scrub and the deletion apply only to the record with
  that attempt's key, and the mark only while the attempt is current, so a
  stopped attempt that resumes never touches a newer attempt's record.
  On confirmation the replaced key is listed as abandoned before the new
  identity is saved, and every obsolete key leaves the list only after its own
  deletion succeeds. If the deletion
  fails, the app keeps the confirmed identity and a **Try again** cleanup state.
  Launch never resumes a concluded record: one that is marked, or whose key is
  the confirmed key or an abandoned key.
- A replacement link is unlocked only after `pairing-invite-unusable` and a
  `GET /api/v1/me` 401 that the service reports as
  `unauthorisedWithCheckedToken`: the token used the profile's audience and the
  device clock agreed with the API's `Date` header. A plain 401 or a transport
  failure never unlocks one. Abandoned pending keys are deleted only after a
  later pairing is confirmed.
- A `device-revoked` answer while pairing concerns only the pending key: the
  app deletes that key and the pending record, and never the confirmed
  identity, even when the confirmed record cannot be read. The record is first
  marked revoked, so a launch removes it instead of resuming it. The key is
  listed as abandoned before it is deleted (a key that cannot be listed is not
  deleted, and keeps its record), and leaves the list only once the record is
  gone. A failed step keeps a reference on disk across restarts; the next
  confirmed pairing or **Unpair** deletes a listed key. With a confirmed
  identity it stays paired. The unsigned profile call and the unsigned redemption never wipe anything; a
  revocation answer to the redemption is a definite refusal, and the app
  continues by confirming. **Unpair** in
  Settings asks the API to revoke the device when reachable and removes local
  data either way.
- Revocation and **Unpair** check that every key and record deletion
  succeeded. **Unpair** first marks any pending attempt revoked and scrubs its
  raw link. It keeps any record whose key references cannot be read, and then
  deletes no key at all, so no key loses its only reference, and lists a key it could not delete as
  abandoned before removing the identity records; the list empties only when
  nothing remains. Throughout, a key loses its last durable reference only
  after the key itself is deleted: every cleanup lists its keys as abandoned,
  deletes the records, then deletes the keys and unlists each one only after its
  own deletion. If any failed, the app says so and keeps a **Try again** state
  that retries the cleanup and refuses new links until it succeeds.
- A storage error or a cleanup that keeps failing has a way out. While a
  confirmed identity still loads, the paired shell stays reachable with a
  banner and **View**, as for a pending replacement. Both cards also offer
  **Remove pairing data** behind a confirmation: it lists every key it can still
  read as abandoned, deletes the three stored items even when they cannot be
  decoded (replacing an undecodable abandoned-key list), then deletes every
  key it collected. A key it could not list has no durable reference once the
  records are gone, so it is deleted at once; one that cannot be deleted stays
  in the cleanup for **Try again**. Only undecodable data counts as absent: any
  other read failure, which may be transient, stops the removal before anything
  is deleted and shows the storage error again.
