---
status: in-progress
author: Jack (owner), drafted by Claude Opus 5.5 (agent)
created: "2026-12-08"
approval:
  by: Jack
  date: "2026-12-08"
work-items:
  - provider: subspace
    project: SUB
    id: SUB-75
    parent-id: SUB-8
    last-verified: "2026-12-08"
---

# Intent: Subspace on iPhone and iPad

## Problem and reason to act

Subspace has no mobile client. The root README tells people to reach their
agents from Slack on a phone. Members who are away from their desk cannot
read or answer their fleet channels, or check and update the issues their
agents are working on, without a laptop.

The owner wants a native iPhone and iPad app whose first release covers IRC
and issues. A member should pair it from their desktop by scanning a QR code
or opening a link, and it should work whether the device reaches the private
network through an app-embedded Tailscale node or through a VPN the device
already runs.

## Affected users and systems

- **Members** of a Subspace deployment who already use Desktop and want the
  same channels and issues on a phone or tablet.
- **Subspace Desktop** (`subspace-desktop/`). It issues the pairing invite
  and shows the QR code and link. Its Rust is also the source of the logic
  the app shares. Today much of that logic sits inside GPUI views.
- **The Subspace API** (`subspace-api/`). Pairing, device tokens, issues and
  IRC credentials already exist. Its contract currently forbids an invite in
  a URL.
- **Ergo IRC** (`subspace-irc/`) and the private network: Headscale or an
  existing VPN.

## Desired outcome and success measures

- A member pairs a fresh iPhone or iPad from Desktop in one step and then
  uses fleet channels and issues as themselves, over Wi-Fi or cellular.
- The app works with no VPN profile and no separate Tailscale app when the
  deployment offers Headscale. It also works over an existing VPN such as
  the Tailscale app or Cloudflare WARP.
- Revoking the device cuts its API and IRC access without affecting the
  member's other devices.
- Desktop and the app share one implementation of the IRC protocol, IRC
  state, API client and device signing. Desktop's behaviour does not change.

The acceptance checks in SUB-75 describe success on physical devices.

## Constraints and exclusions

- **Native SwiftUI with a shared Rust core** through UniFFI
  (D-00117-SUB). The app lives in `subspace-ios/`. Its structure, agent
  rules, checks and release tooling follow the iOS client in
  `anomalyco/opencode-mobile`. That repository has no licence, so we follow
  its patterns and write our own files.
- **Refactoring Desktop for reuse is in scope** (D-00118-SUB). Desktop
  behaviour stays the same and its tests and checks keep passing.
- **A `subspace://` link may carry the single-use invite** (D-00116-SUB), in
  the URL fragment, expiring in at most 5 minutes.
- Device keys sign every request on every network; the private network
  provides connectivity only (D-00052-SUB).
- **Excluded from the first release:** push notifications, Decisions,
  Projects, Documents, the Fleet Console, GitHub and other Spaces, Android,
  and a web-view app shell.

## Evidence and open questions

Research behind this intent is recorded on SUB-75: crate-by-crate reuse,
the pairing contract and its gaps, the embedded and existing network
options, and IRC credentials and history. Checked against `main` at
`376fa362c`.

A build experiment confirmed the reuse on both iOS targets (comment on
SUB-75): the IRC client builds unchanged, and the API client builds once its
GPUI parts sit behind a feature (15 files, +89/−19) while Desktop still
type-checks and its tests pass. `keyring` compiles for iOS but has no usable
default store there at run time.

Open questions for the specification:

- The minimum iOS version, given that TailscaleKit's project defaults to
  iOS 18.1 and `URLSession` SOCKS5 support starts at iOS 17.
- The pairing link and QR payload format.
- When the app chooses the embedded network over the existing one.
- Whether a phone invite may coexist with a pending browser invite.
- The iPad layout.
