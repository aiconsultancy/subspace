---
from: spec.md
status: approved
created: "2026-12-07"
approval:
  by: Requester (implementation choices delegated for autopilot)
  date: "2026-12-07"
work-items: []
---

# Delivery: Recover the connection in the startup window

Implement REQ-01 through REQ-05 on the pairing startup branch. The product
owns the setup choices, validation and writes. The Framework hosts an early
window but does not know about accounts, invites or networking.

The ordinary Settings window is not available at this stage. Reuse the
early-window host, the native file picker and shared form controls instead of
starting the workspace without its account. After saving, start a fresh app
process with the same environment to avoid stale process-wide route and
identity settings.

Validate before writing and protect the existing profile and identities.
Leave non-recoverable failures on the diagnostic path. Keep the current CLI
import's no-overwrite behaviour.

## Work

- [Protect the pairing profile](task-01-protect-pairing-profile.md): typed
  recovery cases, invite validation and safe profile changes.
- [Open setup at startup](task-02-open-startup-setup.md): both forms, save
  and continue, keyboard and capture checks.

## Verification

The GPUI tests select both invite types, cancel without saving, and read
back the profile after **Save and continue**. The existing-network test
selects the route, opens the picker and saves using only the keyboard.
These tests replace the app relaunch with a test callback.
Separate process tests run the real desktop binary headlessly and verify that
startup restores the previous route before pairing after an interrupted save.
The recovery tests cover rejected invites, same-origin identity reuse, pinned
settings and keeping a copy of malformed settings. A separate
`--import-enrolment` smoke check confirmed that reimporting the same bundle
works and that a different destination cannot overwrite the profile.

An invite saved through setup stays bound to the selected API origin even
if an environment override changes at the next launch. Tests also cover
two setup windows saving in succession and repairing a pinned address
without asking an already paired device for another invite. The profile
tests exercise correcting loose permissions on an identical credential and
restoring the original after an interrupted save. The system route leaves
an unreadable Headscale key untouched, and recovery of a pending pairing
keeps any invite that this attempt did not submit.

![Startup diagnostic alongside a selected device invite](evidence/setup-review.png)

The macOS fixture shows [the device invite picker](evidence/setup-device-invite.png),
[the destination after selection](evidence/setup-device-selected.png) and
[the existing private network form](evidence/setup-private-network.png).
A second fixture shows the [underlying Headscale error](evidence/setup-headscale-failure.png);
a clipboard test checks that **Copy details** keeps that error.
These windows use GPUI Kit's early-startup theme, before the workspace theme
loads. The baseline is the diagnostic on `origin/main`.

On macOS, `make check` and `make quality` passed for Desktop and Framework.
Framework quality reported an unrelated stale suppression in the rich-text
view. The Desktop packaging fixture passed without its optional Ghostty cache.

The captures do not prove that a relaunched desktop reaches the workspace.
That requires an isolated end-to-end run or live enrolment with an authorised
test deployment. Live Headscale, Tailscale and Cloudflare WARP enrolment
and native Windows and Linux interaction were not exercised.

No tracker item is linked to this change. See [external references](ext-refs.md)
for the pull request and its review state.
