---
from: spec.md
status: draft
created: "2026-12-09"
related:
  - task-14-device-acceptance.md
---

# Acceptance matrix: Subspace on iPhone and iPad

Maps every acceptance example in [`spec.md`](spec.md) (`A-01` to `A-19`) to its
verification method, current automation status, and physical-device runbook.

"Planned" means the named test does not exist yet and belongs to the task in
brackets. "Merged" means present on `main` at the time of writing. The status
column tracks the shell that is on `main` today: the feature screens (tasks 09
to 13) are still drafts.

## Summary matrix

| ID | REQ | Verification tiers | Current status | Notes / why device-only |
| --- | --- | --- | --- | --- |
| A-01 | 01, 02, 04, 05 | Device-only (full flow); Rust (`PairingLinkTests`, shared link vectors) for parsing | Device-only for the flow; parsing automated | Needs a real cellular radio (Wi-Fi off), a camera scan of Desktop's QR code, a Secure Enclave P-256 key, and an embedded Tailscale node that raises no VPN prompt. The embedded node is task 10. |
| A-02 | 01, 04, 05 | Device-only (full flow); Unit (route selection, planned in task 10) | Device-only | Needs the third-party Tailscale app running on the device beside the app, and a sign-in invite from a Desktop on the existing private network. |
| A-03 | 02, 04 | Rust (`PairingLinkTests`, vectors `one second past the skew is expired` and `exactly five minutes past expiry is still accepted`); Unit (used-invite state, planned in task 09 as `PairingModelTests`); Simulator UI (`PairingAcceptanceTests`, skipped) | Rust merged; UI skipped (task 09) | Expired link refused before any request. Used invite reports that it can no longer be used and leaves no active identity. |
| A-04 | 02 | Rust (`PairingLinkTests`, vectors `unknown version` and `API over plain HTTP`); Simulator UI (`PairingAcceptanceTests`, skipped) | Rust merged; UI skipped (task 09) | Link with `v=2` or `api=http://…` refused, with nothing stored. |
| A-05 | 05 | Unit (network mode, planned in task 10); Simulator UI (`NetworkAcceptanceTests`, skipped); Device check, as task 10 requires | UI skipped (task 10) | Automatic mode receives HTTP 401 over the existing network, reports sign-in failure, and never starts the embedded node. A fake API can cover this on the simulator; the device check stays because task 10 lists A-05 on a device. |
| A-06 | 06 | Rust (shared issues core, task 04, in progress); Simulator UI (`WorkspaceAcceptanceTests`, skipped); Device spot-check | UI skipped (task 11) | Comment, create, and change issue state with live updates. The device check verifies live sync against Desktop. |
| A-07 | 06 | Rust (stale-version handling, task 04); Simulator UI (`WorkspaceAcceptanceTests`, skipped) | UI skipped (task 11) | Stale-version conflict reloads the issue and keeps the unsent description text. |
| A-08 | 07 | Rust (shared IRC core, task 03, merged); Simulator UI (`WorkspaceAcceptanceTests`, skipped); Device spot-check | UI skipped (task 12) | Send a message in a fleet channel. The device check confirms it is visible on a second client. |
| A-09 | 08 | Rust (`draft/chathistory` ordering and de-duplication, planned in task 12; `clients/irc` history tests exist but do not assert this); Device-only (lock and background) | Device-only for lock and resume | Needs a real 10-minute screen lock and iOS background suspension. The simulator cannot reproduce either, so only the catch-up logic is tested there. |
| A-10 | 08 | Device-only | Device-only | Needs a real Wi-Fi to cellular interface handoff (`NWPathMonitor` path change) with an IRC channel open. The simulator cannot switch radios. |
| A-11 | 09 | Unit (`PairingModelTests`, task 09); Simulator UI (`PairingAcceptanceTests`, skipped); Device check for Keychain and cache wipe | UI skipped (task 09) | Revocation from Desktop returns the app to pairing with its data removed, and Desktop keeps working. The API's `urn:subspace:problem:device-revoked` is merged in `subspace-api/src/problems.ts`. |
| A-12 | 10 | Simulator UI (`ShellAcceptanceTests`, active baseline; `WorkspaceAcceptanceTests` shortcut test, skipped); Device check | Baseline active; shortcut test skipped (task 13) | Physical iPad check: hardware keyboard `⌘K` and `⌘↩` in Split View and Stage Manager. Task 13 requires this on an iPad. |
| A-13 | 11 | Automated Rust: `make check` and `make quality` in `subspace-framework/` and `subspace-desktop/` | Automated | Runs in CI and the pre-push hook after every shared Rust change. Nothing in `subspace-ios` is needed. |
| A-14 | 12 | Rust/Unit (`PairingLinkTests`, `DeviceKeyTests` redaction tests); Simulator UI (`ShellAcceptanceTests`, unpaired shell has no secret markers); Device check of OS logs and crash reports | Automated in Unit and the shell; device check pending | The device check searches Console.app logs and crash reports for the invite prefix, a pre-auth key, the IRC password and a device token. |
| A-15 | 04 | Unit (`PairingModelTests`, task 09); Simulator UI (`PairingAcceptanceTests`, skipped, with a fake that drops the response and returns 401 once); Device check for Keychain persistence | UI skipped (task 09) | Lost redemption response, one transient `GET /api/v1/me` 401, restart preserving the pending identity, and the 15-minute budget with **Check again** and the administrator path. |
| A-16 | 09 | Unit (`PairingModelTests`, task 09); Unit (IRC credential refresh, task 12); Simulator UI (`PairingAcceptanceTests`, skipped; the IRC leg also waits for task 12); Device check | UI skipped (tasks 09, 12) | Offline expiry of the IRC password and device token keeps identity and data, and reconnects with fresh credentials. |
| A-17 | 02 | Unit (trust evaluation, task 09); Simulator UI (`PairingAcceptanceTests`, skipped); Device check | UI skipped (task 09) | A pinned `ca` against servers that omit the private root stops before any credential is sent. **Gap:** no task file claims A-17 yet; see "Open items". |
| A-18 | 01, 03 | API integration tests (`subspace-api/tests/invite-authority.test.ts` and `pairing.test.ts`, task 15); Desktop tests (task 06); Device check | API automated; device check pending | Closing Desktop's pairing screen cancels the unused invite, so the phone's later redemption is refused. |
| A-19 | 09 | Unit (`PairingModelTests`, task 09); Simulator UI (`PairingAcceptanceTests`, skipped, needs task 10 too); Device check | UI skipped (tasks 09, 10) | Embedded-only device revoked while offline shows the unreachable state and keeps its data. Local **Unpair** removes the data without the network. |

## Verification tier definitions

- **Rust / Unit (`make core-test`, `make test`, `make check` in the Rust
  projects):** pure domain logic, link parsing and encoding (against the shared
  vectors in `subspace-desktop/clients/subspace-api/tests/pairing_link_vectors.json`),
  device signing, the Keychain abstraction, and state machines with injected
  clocks and fakes.
- **Simulator Acceptance UI (`make acceptance`):** `SubspaceUITests` scenarios
  selected by `TestPlans/Acceptance.xctestplan`. They launch the app with
  `-subspace-acceptance`, a debug-only argument that the feature lanes will read
  when they add their fakes. Today the app ignores it. Scenarios that wait for an
  unmerged feature use `XCTSkip` with the owning task, so the suite stays green
  while it tracks readiness. The Smoke plan skips these classes (see
  `TestPlans/Smoke.xctestplan`), so `make smoke` never runs them.
- **Device-only (task 14):** behaviour that needs physical Apple hardware: the
  Secure Enclave, a Keychain that persists across reboots, cellular and Wi-Fi
  radios, iOS lock and background suspension, third-party Tailscale coexistence,
  and a real Desktop with a Headscale deployment.

## Device-only runbook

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

### 1. Pairing a real iPhone from Desktop on cellular (A-01, Secure Enclave, embedded Tailscale)

1. Confirm the iPhone has a fresh install of Subspace (no prior Keychain items)
   and does **not** have the Tailscale app connected.
2. Turn **Wi-Fi off** on the iPhone so only cellular data is active.
3. On Desktop, open **Pair a phone or tablet** and wait for the QR code and
   expiry countdown to appear.
4. On the iPhone, open Subspace and scan Desktop's QR code with the in-app
   scanner (grant camera permission when asked). Paste link is the fallback.
5. **Pass criteria:**
   - No iOS VPN configuration prompt appears and the Tailscale app is not used.
   - Subspace joins Headscale as an embedded node, generates a P-256 key in
     the Secure Enclave, redeems the invite, and confirms via `GET /api/v1/me`.
   - Subspace shows the member's name, and Settings shows **Embedded** as the
     network in use.
   - Desktop updates to **Paired** with the iPhone's `<device model> (<device name>)`
     label.

### 2. Pairing over an existing private network (A-02)

1. Unpair the iPhone (or use a fresh install), connect the third-party
   Tailscale app to the test tailnet, and turn Wi-Fi back on.
2. From a Desktop that does not use managed Headscale (so it issues a sign-in
   invite without `key`), open **Pair a phone or tablet** and scan the QR code
   shown on Desktop with the iPhone.
3. **Pass criteria:**
   - Pairing completes without starting an embedded Tailscale node.
   - Settings shows **Existing network** in use.

### 3. Keychain persistence across app kill and device reboot (A-15)

1. Pair the iPhone (either confirmed, or with the redemption response dropped
   by a proxy or firewall, so the app says it is still confirming pairing).
2. Force-quit Subspace from the iOS app switcher and relaunch it.
3. Power the iPhone completely off, boot it back up, unlock it, and open
   Subspace.
4. **Pass criteria:**
   - A confirmed identity stays signed in across force-quit and reboot.
   - A pending identity stays in the still-confirming state across force-quit
     and reboot, starts a fresh 15-minute budget on launch, and completes once
     the API responds.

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

### 5. Revocation wipe and offline recovery — online, offline embedded-only (A-11, A-16, A-19)

1. **Online revocation (A-11):** On a paired iPhone with active connectivity,
   revoke the iPhone from Desktop's device list. Trigger an API request on the
   iPhone (for example, refresh Issues or return to foreground).
   - **Pass criteria:** Subspace receives `urn:subspace:problem:device-revoked`,
     deletes the Secure Enclave/Keychain identity and cached data, leaves the
     embedded tailnet, and returns to the pairing screen. Desktop keeps working.
2. **Offline embedded-only revocation (A-19):** Pair the iPhone over the
   embedded network (Wi-Fi off, cellular on). Enable Airplane Mode on the iPhone,
   then revoke the iPhone from Desktop (which removes its Headscale node). Turn
   Airplane Mode off so cellular returns.
   - **Pass criteria:** Subspace shows that it cannot reach the deployment and
     keeps its local data (does not auto-wipe on unreachable network). Open
     **Settings**, tap **Unpair**, and confirm. Local data and Keychain items
     are removed immediately without network access, and Subspace returns to
     pairing with guidance to revoke the device from Desktop.
3. **Offline credential expiry (A-16):** On a test deployment configured with
   short IRC password and device token lifetimes, pair the iPhone and then put
   it in Airplane Mode until both lifetimes have passed. Turn Airplane Mode off.
   - **Pass criteria:** Subspace keeps its identity and cached data, then
     reconnects to the API and to IRC with fresh credentials, without asking for
     a new link. The lifetimes come from the test deployment's configuration.

### 6. Live Desktop interoperability checks (A-06, A-08, A-17, A-18)

- **A-06 / A-08:** On a paired iPhone, comment on an issue, create an issue,
  change its state, and post in a fleet channel while Desktop is open; verify
  live updates on Desktop.
- **A-17:** Point a test deployment with `ca` set at a TLS listener that omits
  the private root from its chain; attempt to pair on the iPhone and verify
  pairing stops before sending credentials with the administrator message
  ("configure the servers to send it; a new pairing link will not help") and no
  root-installation prompt.
- **A-18:** Open **Pair a phone or tablet** on Desktop, note or photograph the
  QR code, close the Desktop pairing screen before scanning, then scan on the
  iPhone; verify the redemption is refused as unusable.

### 7. iPad layout and hardware keyboard shortcuts (A-12)

1. Pair the physical iPad with an external keyboard attached.
2. Open Subspace in full screen, in **Split View** (1/2 and 1/3 widths), and in
   **Stage Manager** resized windows.
3. Press `⌘1` (Channels), `⌘2` (Issues), `⌘K` (quick jump to an issue), `⌘N`
   (new issue), and `⌘↩` (send message/comment).
4. **Pass criteria:** Sidebar, list, and detail panes adapt cleanly and both
   `⌘K` and `⌘↩` work in Split View and Stage Manager.

### 8. Log and crash-report secret audit (A-14)

1. Attach the paired iPhone to a Mac and stream unified logs in Console.app for
   the `Subspace` process while completing a full pairing flow and sending an
   IRC message.
2. Capture a crash/diagnostic report (or inspect `~/Library/Logs/CrashReporter/MobileDevice/`).
3. Search both the captured logs and crash report for the exact invite string
   (`spair1.`), Headscale pre-auth key, IRC password, and device JWT.
4. **Pass criteria:** Zero matches for any secret material.

## Open items

- **A-17 has no owner.** Task 09's acceptance line lists A-03, A-04, A-11, A-15
  and A-16 (and A-19 with task 10), but not A-17. The trust rules sit in REQ-02
  and REQ-05. The coordinator should either add A-17 to task 09 or name another
  owner.
- **Task 14 lists A-01 to A-14 only**, while `delivery.md` requires A-01 to A-19
  on a device. This matrix's runbook covers A-01 to A-19. The task 14 work list
  should be aligned to match.
- **A-05 and A-16 device coverage.** Task 10 lists A-05 for a device only, and
  task 09 lists A-16 for the simulator. This matrix keeps both tiers.
- **A-09 simulator coverage.** Task 12 says "A-08 to A-10" as unit tests, but
  lock and radio handoff cannot run on the simulator. This matrix records A-09
  and A-10 as device-only for those parts.
- **Launch argument.** `-subspace-acceptance` is passed by the tests but read by
  no code yet. The first feature PR that adds fakes must read it under `#if DEBUG`.
