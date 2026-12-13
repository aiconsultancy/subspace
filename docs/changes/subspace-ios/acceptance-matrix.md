---
from: spec.md
status: draft
created: "2026-12-09"
related:
  - task-14-device-acceptance.md
---

# Acceptance matrix: Subspace on iPhone and iPad

Maps every acceptance example in [`spec.md`](spec.md) (`A-01` to `A-19`) to its
verification method, its status, its owning task, and the physical-device
runbook. Results are recorded in [task 14](task-14-device-acceptance.md).

## Status and owners

Each check is one of:

- **Merged:** automated and on `main`. CI or the named command runs it.
- **Planned:** not written yet. The owner is the task whose acceptance list
  must add it. A skipped scenario is a planned check that is already named in
  the test suite.
- **Device:** needs a physical device run from the [runbook](#device-only-runbook).
  Results are recorded in task 14.

Owners are the tasks in `docs/changes/subspace-ios/`: 09 pairing, 10 network,
11 issues, 12 channels, 13 iPad, 14 device acceptance, 15 API pairing.

## Evidence available now

- **A-03 and A-04 (merged, CI):** the Swift tests `PairingLinkTests` run the
  shared pairing-link vectors in the Unit plan (`make test`, run by
  `ios.yml`). The vectors cover the five-minute skew, an expired link, an
  unknown version, and `api=http`. No simulator UI check exists yet: the
  scenarios are skipped until task 09.
- **A-07 (not covered):** no merged check. The stale-version reload and the
  unsent text belong to task 11, whose work list names stale-version handling.
  Task 04 (shared issue logic) does not name it.
- **A-13 (partial):** `make check` and `make quality` in `subspace-desktop/` and
  `subspace-framework/` run in pre-push only when a push changes those
  projects. No CI workflow in this repository runs them. This is not full
  acceptance. Full acceptance needs both commands run on the tree after the
  shared Rust changes. No task file owns that run; it is an open item below.

## Summary matrix

| ID | REQ | Verification | Status and owner | Notes |
| --- | --- | --- | --- | --- |
| A-01 | 01, 02, 04, 05 | Device: full pairing flow. Merged: Swift `PairingLinkTests` for link parsing | Device (runbook §1). Flow planned in task 09 (redeem) and task 10 (embedded node) | Needs a real cellular radio (Wi-Fi off), a scan of Desktop's on-screen QR code, a Secure Enclave key, and an embedded Tailscale node with no VPN prompt. The Secure Enclave check is observable: Settings shows a **Key storage** field, which task 09 adds for this check, with the value **Secure Enclave**. |
| A-02 | 01, 04, 05 | Device: sign-in invite over the existing network. Planned: route selection unit test | Device (runbook §2). Planned in task 10 | Needs the third-party Tailscale app running beside the app, and a sign-in invite from a Desktop on the existing private network. |
| A-03 | 02, 04 | Merged: `PairingLinkTests` vectors. Planned: `PairingModelTests` (used invite) and skipped UI scenario | Merged for the link; planned in task 09 for the used-invite state and the UI | The expired link is refused before any request. The used invite reports that it can no longer be used and leaves no active identity. |
| A-04 | 02 | Merged: `PairingLinkTests` vectors (unknown version, `api=http`). Planned: skipped UI scenario | Merged for the link; UI planned in task 09 | `v=2` or `api=http://…` is refused with nothing stored. |
| A-05 | 05 | Planned: network-mode unit test and skipped UI scenario (task 10). Device: runbook §6 | Planned in task 10 (simulator with fakes and device) | Automatic mode, with an embedded fallback available, gets a controlled HTTP 401 over the existing route. The app reports the sign-in failure and the embedded node never starts. |
| A-06 | 06 | Planned: shared issue logic and skipped UI scenario. Device: live sync against Desktop (runbook §7) | Planned in task 11 (UI) and task 04 (core) | Comment, create, and change state, with live updates in both clients. |
| A-07 | 06 | Planned: stale-version reload and unsent text (skipped UI scenario) | Planned in task 11 | A stale write reloads the issue and keeps the unsent description. Not covered by merged evidence. |
| A-08 | 07 | Merged: shared IRC core (task 03). Planned: skipped UI scenario. Device: second-client check (runbook §7) | Core merged; app planned in task 12 | Send a message in a fleet channel; a second client shows it. |
| A-09 | 08 | Planned: `draft/chathistory` catch-up ordering and de-duplication (unit, task 12). Device: 10-minute lock (runbook §4) | Planned in task 12 (unit); device in task 14 | The simulator cannot reproduce a real lock or background suspension. Only the catch-up logic is tested there. |
| A-10 | 08 | Planned: unit tests for reconnect without loss or repeats (task 12). Device: Wi-Fi to cellular handoff (runbook §4) | Planned in task 12 (unit); device in task 14 | The simulator cannot switch radios, so the handoff is device-only. |
| A-11 | 09 | Planned: `PairingModelTests` and skipped UI scenario (task 09). Device: online revocation (runbook §5) | Planned in task 09; device in task 14. Merged: the API's `urn:subspace:problem:device-revoked` (`subspace-api/src/problems.ts`) | Revocation returns the app to pairing with its data removed. Desktop keeps working. |
| A-12 | 10 | Device: iPad, hardware keyboard, Split View and Stage Manager (runbook §8). Planned: skipped scenario `WorkspaceAcceptanceTests.testA12…`, which needs an iPad destination | Device in task 14; scenario and iPad layout in task 13 | The acceptance tier runs on iPhone, so the iPad layout is not covered by that tier. |
| A-13 | 11 | Partial: pre-push runs `make check` and `make quality` for changed projects only (see Evidence). Full run open | Open; no task file owns the full run (see [Open items](#open-items)) | Desktop's existing checks, run on the tree after each shared Rust change. |
| A-14 | 12 | Merged: Swift `PairingLinkTests` and `DeviceKeyTests` redaction tests. Planned: skipped scenario `PairingAcceptanceTests.testA14…` (task 09). Device: fresh log and crash-report audit (runbook §9) | Unit redaction tests only; device audit pending (task 14) | The unit tests check redaction in Swift values and errors. They do not audit logs or crash reports, so the device run must produce a fresh report. |
| A-15 | 04 | Planned: `PairingModelTests` and skipped UI scenario (task 09). Device: restart while pending (runbook §3) | Planned in task 09; device in task 14 | Two cases, both with a restart while pending: a 401 before the commit, and an unknown response after `exp`. |
| A-16 | 09 | Planned: `PairingModelTests` (task 09); IRC refresh unit test (task 12); skipped UI scenario (task 09, IRC leg waits for task 12). Device: runbook §5 step 3 | Planned in tasks 09 and 12; device in task 14 | Offline expiry of the IRC password and device token keeps identity and data, and reconnects with fresh credentials. |
| A-17 | 02 | Planned: trust evaluation unit tests, REQ-02 (task 09). Skipped UI scenario (task 09). Device: runbook §7 | Planned in task 09 | With `ca` set against servers that omit the private root, pairing stops before any credential is sent. |
| A-18 | 01, 03 | Merged: `subspace-api/tests/devices.test.ts:429` (the issuer cancels a pending invite; another member's or a revoked one is refused). Merged: Desktop `closing_cancels_an_invite_that_may_still_be_unused` (`subspace-desktop/products/subspace/src/pairing_settings/phone/tests.rs:134`). Device: runbook §7 | API and Desktop merged (tasks 15 and 06); device in task 14 | Closing Desktop's pairing screen cancels the unused invite, so the later redemption is refused. |
| A-19 | 09 | Planned: `PairingModelTests` and skipped UI scenario (tasks 09 and 10). Device: runbook §5 step 2 | Planned in tasks 09 and 10; device in task 14 | An embedded-only device revoked while offline shows the unreachable state and keeps its data. Local **Unpair** removes the data without the network. |

## Verification tier definitions

- **Rust and Swift unit (`make core-test`, `make test`):** pure domain logic,
  link parsing and encoding (the Swift tests `PairingLinkTests` run the shared
  vectors in `subspace-desktop/clients/subspace-api/tests/pairing_link_vectors.json`),
  device signing, the Keychain abstraction, and state machines with injected
  clocks and fakes. `make test` runs in CI.
- **Simulator acceptance UI (`make acceptance`, run in CI after smoke):**
  `SubspaceUITests` scenarios selected by `TestPlans/Acceptance.xctestplan`.
  The tier runs on iPhone. Every scenario derives from `AcceptanceTestCase`,
  which launches the app with `--uitesting-fixture` and asserts the
  `subspace.fixture-mode` marker, the DEBUG seam in `SubspaceApp` (see
  `FixtureEnvironment`). Feature lanes wire their in-memory fakes into that
  seam. A scenario that waits for an unmerged feature still launches in fixture
  mode, then `XCTSkip`s with the owning task, so a broken seam fails the suite.
  The Smoke plan selects only its own smoke classes, so `make smoke` never runs
  an acceptance or capture class.
- **Device (task 14):** behaviour that needs physical Apple hardware: the
  Secure Enclave, a Keychain that persists across reboots, cellular and Wi-Fi
  radios, iOS lock and background suspension, third-party Tailscale
  coexistence, and a real Desktop with a Headscale deployment.

## Device-only runbook

### Rules for every run

- **Never photograph or screenshot a live pairing QR code or pairing link.** The
  code and the link each carry a redeemable invite, and the code can carry a
  Headscale pre-auth key. Photos can sync to other devices. Scan the code from
  the Desktop screen, and transfer links only as described in §7 (A-18). Do not
  capture the screen during any pairing step, and do not paste a link anywhere
  except the app's **Paste link** field.
- Use only the test deployment, with fictional identities.
- Record each result in [task 14](task-14-device-acceptance.md), with the date,
  the build, and the report locations.

### Prerequisites

- Physical iPhone (iOS 18 or later) with active cellular data and the
  signed Subspace development build installed.
- Physical iPad (iPadOS 18 or later) with an external hardware keyboard
  attached, capable of Split View and Stage Manager.
- Paired Subspace Desktop connected to a test deployment (`https://api.example.com`)
  with Headscale enabled (`https://headscale.example.com`) and at least one
  fleet IRC channel.
- Mac connected via USB for Console.app log streaming and crash-report
  inspection (`Window › Devices and Simulators`).

### Test rigs

- **Response-dropping proxy (A-15):** a proxy on the phone's route to the API.
  It drops the redemption response after the API commits it, or returns HTTP
  401 once for `GET /api/v1/me` before the redemption commits.
- **Short-lifetime deployment (A-16):** a test deployment whose IRC password and
  device token lifetimes are set by the operator, short enough to pass during
  an Airplane Mode window and long enough to pair first.
- **Private-root TLS listener (A-17):** a listener whose certificate chain omits
  the private root, with the link's `ca` set to that root's SHA-256
  fingerprint.
- **Controlled 401 on the existing route (A-05):** a proxy on the existing
  network path that answers the API with HTTP 401, while the embedded route
  stays available.

### 1. Pairing a real iPhone from Desktop on cellular (A-01)

1. Confirm the iPhone has a fresh install of Subspace (no prior Keychain items)
   and does **not** have the Tailscale app connected.
2. Turn **Wi-Fi off** on the iPhone so only cellular data is active.
3. On Desktop, open **Pair a phone or tablet** and wait for the QR code and
   expiry countdown to appear.
4. On the iPhone, open Subspace and scan the QR code on Desktop's screen with the
   in-app scanner (grant camera permission when asked). Do not photograph it.
5. **Pass criteria:**
   - No iOS VPN configuration prompt appears and the Tailscale app is not used.
   - Subspace joins Headscale as an embedded node, redeems the invite, and
     confirms via `GET /api/v1/me`.
   - Settings shows a **Key storage** field with the value **Secure Enclave**,
     and shows **Embedded** as the network in use.
   - Subspace shows the member's name.
   - Desktop updates to **Paired** with the iPhone's `<device model> (<device name>)`
     label.

### 2. Pairing over an existing private network (A-02)

1. Unpair the iPhone (or use a fresh install), connect the third-party
   Tailscale app to the test tailnet, and turn Wi-Fi back on.
2. From a Desktop that does not use managed Headscale (so it issues a sign-in
   invite without `key`), open **Pair a phone or tablet**, then scan the QR code
   on Desktop's screen with the iPhone. Do not photograph it.
3. **Pass criteria:**
   - Pairing completes without starting an embedded Tailscale node.
   - Settings shows **Existing network** in use.

### 3. Restart while pending, and Keychain persistence (A-15)

Both cases must restart the app while the identity is pending.

- **Case a: a 401 before the commit.** Put the response-dropping proxy in the
  path so `GET /api/v1/me` returns 401 once before the redemption commits. Let
  the app show that it is still confirming, then force-quit it from the app
  switcher and relaunch.
  - **Pass criteria:** the pending identity survives the restart, the app retries
    with the same invite, and pairing completes.
- **Case b: an unknown response after `exp`.** Drop the redemption response
  after the API commits it, and let the link's `exp` pass while the app is still
  pending. Force-quit and relaunch the app.
  - **Pass criteria:** the app shows no expiry message. Pairing is confirmed by
    `GET /api/v1/me`. If the budget runs out first, the app offers **Check again**.
- **Reboot, for both cases:** power the iPhone off, boot it, unlock it and open
  Subspace.
  - **Pass criteria:** a confirmed identity stays signed in. A pending identity
    stays pending and starts a fresh 15-minute budget on launch.

### 4. Background / 10-minute lock catch-up and Wi-Fi → cellular handoff (A-09, A-10)

1. Open a fleet channel on the paired iPhone.
2. Lock the iPhone for **10 minutes** while a second client (Desktop) posts at
   least 5 ordered messages to that channel.
3. Unlock the iPhone and bring Subspace to the foreground.
4. **Pass criteria (A-09):** Subspace reconnects, fetches missed messages via
   `draft/chathistory`, and renders every missed message once each in order.
5. With the channel still open on Wi-Fi, turn **Wi-Fi off** (dropping to
   cellular) while Desktop posts 3 more messages; reply from the iPhone.
6. **Pass criteria (A-10):** Subspace reconnects over cellular without losing or
   duplicating messages, and the iPhone's reply appears on Desktop.

### 5. Revocation wipe and offline recovery (A-11, A-16, A-19)

1. **Online revocation (A-11):** pair the iPhone over the embedded network first
   (Wi-Fi off, cellular on), so it has joined Headscale. Then turn Wi-Fi on and
   check that the phone reaches the API over its own existing route: an
   `GET /api/v1/me` from the app succeeds with the embedded route not in use.
   Only then revoke the iPhone from Desktop's device list. Headscale removes the
   node, so the typed revocation must arrive over the existing route. Trigger an
   API request on the iPhone (refresh Issues or return to the foreground).
   - **Pass criteria:** Subspace receives `urn:subspace:problem:device-revoked`,
     deletes the Secure Enclave/Keychain identity and cached data, leaves the
     embedded tailnet, and returns to the pairing screen. Desktop keeps working.
2. **Offline embedded-only revocation (A-19):** pair the iPhone over the
   embedded network (Wi-Fi off, cellular on). Enable Airplane Mode on the iPhone,
   then revoke the iPhone from Desktop (which removes its Headscale node). Turn
   Airplane Mode off so cellular returns.
   - **Pass criteria:** Subspace shows that it cannot reach the deployment and
     keeps its local data (does not auto-wipe on unreachable network). Open
     **Settings**, tap **Unpair**, and confirm. Local data and Keychain items
     are removed immediately without network access, and Subspace returns to
     pairing with guidance to revoke the device from Desktop.
3. **Offline credential expiry (A-16):** on the short-lifetime deployment, pair
   the iPhone and then put it in Airplane Mode until both lifetimes have passed.
   Turn Airplane Mode off.
   - **Pass criteria:** Subspace keeps its identity and cached data, then
     reconnects to the API and to IRC with fresh credentials, without asking for
     a new link.

### 6. Automatic network mode, with a controlled 401 (A-05)

1. Pair the iPhone over the embedded network, so an embedded route is available
   for fallback. Open Settings and select **Automatic**.
2. Turn Wi-Fi on so the existing route is back, and let the app use it.
3. Confirm the embedded node is stopped: Settings does not show the embedded
   node as connected.
4. Turn on the controlled 401 on the existing route, so the API answers HTTP 401
   over the existing network. Keep the embedded route available.
5. Trigger an API request from the app.
   - **Pass criteria:** the app reports a sign-in failure. It does not start the
     embedded node: Settings does not show the embedded node as connected, and
     Headscale shows no new connection from the phone during the attempt. The
     app does not switch networks on a 401.

### 7. Live Desktop interoperability checks (A-06, A-08, A-17, A-18)

- **A-06 / A-08:** On a paired iPhone, comment on an issue, create an issue,
  change its state, and post in a fleet channel while Desktop is open; verify
  live updates on Desktop.
- **A-17:** Point a test deployment with `ca` set at the private-root TLS
  listener. Attempt to pair on the iPhone and verify pairing stops before
  sending credentials, with the administrator message ("configure the servers to
  send it; a new pairing link will not help") and no root-installation prompt.
- **A-18:** use a sign-in-only invite on the test deployment, so the link carries
  no pre-auth key.
  1. Turn off Universal Clipboard on the Mac and on the iPhone for this run, so
     the link does not sync to other devices.
  2. On Desktop, open **Pair a phone or tablet** and choose **Copy link**. Do not
     photograph or screenshot the screen.
  3. Move the link without Universal Clipboard or any other syncing service.
     Paste it into a local-only note on the Mac, such as a note stored on that
     Mac rather than in a synced account, or a plain-text file in a temporary
     folder on the Mac. If the iPhone needs the file, copy it to a temporary
     folder on the iPhone over a USB cable. Do not send it through Messages,
     email, AirDrop or Handoff, do not paste it into the app yet, and never
     photograph or screenshot it.
  4. Close the Desktop pairing screen. This cancels the unused invite.
  5. Within 4 minutes of the invite's creation, copy or type the link from the
     local note or temporary text file into the iPhone's **Paste link** field
     and attempt redemption. Starting within the window means expiry cannot
     explain a refusal.
  6. Delete the local note and the temporary text file on both devices, clear
     the clipboard on both devices, and turn Universal Clipboard back on.
  - **Pass criteria:** the app reports that the invite can no longer be used, and
    stores no active identity.

### 8. iPad layout and hardware keyboard shortcuts (A-12)

1. Pair the physical iPad with an external keyboard attached.
2. Open Subspace in full screen, in **Split View** (1/2 and 1/3 widths), and in
   **Stage Manager** resized windows.
3. Press `⌘1` (Channels), `⌘2` (Issues), `⌘K` (quick jump to an issue), `⌘N`
   (new issue), and `⌘↩` (send message/comment).
4. **Pass criteria:** Sidebar, list, and detail panes adapt cleanly and both
   `⌘K` and `⌘↩` work in Split View and Stage Manager.

### 9. Log and crash-report secret audit (A-14)

1. Before the run, note the time. Attach the paired iPhone to a Mac and stream
   unified logs in Console.app for the `Subspace` process.
2. Complete a full pairing flow and send an IRC message from the phone.
3. Collect a **fresh** crash or diagnostic report, from this run or from after
   the note: check `~/Library/Logs/CrashReporter/MobileDevice/` and the device's
   sysdiagnose. Do not reuse older reports.
4. Search the captured logs and the new report for the invite prefix (`spair1.`),
   the Headscale pre-auth key, the IRC password, and the device JWT.
5. **Pass criteria:** zero matches for any secret material. Record the report
   names and their times in task 14.

## Open items

- **A-13, full Desktop checks.** The pre-push hook runs `make check` and
  `make quality` only for changed projects, so neither runs on the whole tree
  after every shared Rust change. No task file owns that full run, so it
  remains open until an owner records the result.
