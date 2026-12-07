---
status: in-progress
author: GPT-6.2 Sol, coding assistant
created: "2026-12-07"
approval:
  by: Requester
  date: "2026-12-07"
work-items: []
---

# Intent: Recover a connection without leaving Subspace

## Problem and reason to act

A new device can be one invite or one network setting away from connecting,
but Subspace offers **Quit** as the primary action. The clearer error in
[draft PR #213](https://github.com/aiconsultancy/subspace/pull/213) tells
people what to do but still sends them to a terminal or a JSON editor for
routine setup. The goal is to make those choices in Subspace, without
knowing the profile path or editing a configuration file by hand.

## Affected users and systems

People setting up a new paired device or reopening a paired installation
when a connection setting needs attention. This concerns desktop startup.
It does not change the command-line flow.

## Desired outcome and success measures

- A person with a device invite can import it from startup and reach the
  workspace without running a command or manually relaunching the app.
  Subspace shows the destination before saving and stores the invite
  privately, without asking the person to change file permissions.
- A person with authorised access over an existing private network can
  choose that route, review or correct an editable API address, and import
  a sign-in invite when needed. An identity already paired to the same API
  still works without a new invite.
- Invalid input or a rejected invite leaves the person in setup with a
  specific correction to make. They do not have to find or edit
  `connection.json`.
- The primary action helps the person finish setup or correct the affected
  setting. Diagnostics remain selectable and copyable, without exposing
  invite contents or keys. Quit stays available without being the default
  for a problem that can be fixed here.

## Constraints and exclusions

- Embedded Headscale remains the default. Switching routes is explicit;
  failure never switches routes or identity providers for the person.
- Keep the deployment's HTTPS verification, pairing and network access rules.
  Do not let a local edit override a setting locked by the deployment or
  imply that editing a file can override an environment value.
- Failed, cancelled or conflicting changes must not silently replace an
  existing profile or device identity. Keep unrelated settings intact when
  the existing file can be read. If the file cannot be read as settings,
  keep a backup and ask before replacing it. An unreadable device identity
  is not a reason to create a new one.
- No standalone retry or reconnect feature, general settings editor, or
  local-only workspace. An action that merely opens the profile folder or an
  external editor does not meet the goal.

## Evidence and open questions

- [Startup capture](evidence/startup-after.png) shows **Copy details** and
  **Quit**, with no recovery action.
- [Product launch](../../../products/subspace/src/main.rs) reports
  configuration failures before creating the workspace. The launch code
  installs process-wide connection settings, so continuing after an edit
  must use the new settings rather than the previous launch's values.
- [Invite import](../../../products/subspace/src/enrolment.rs) already checks
  the device invite bundle and refuses to replace different profile files
  or an existing device identity. A desktop import must handle that refusal
  without leaving the user stranded or weakening the guard.
- The Claude Opus 5.5 UX review found that
  [pairing](../../../products/subspace/src/pairing.rs) can save a pending
  identity before reading the invite, even when no invite is present. The
  importer then sees an identity file and refuses to proceed. It also found
  that the [file vault](../../../../subspace-framework/services/core/src/vault.rs)
  treats an unreadable or malformed file as empty, which can lead to
  overwriting an identity. Source inspection confirmed both paths. A
  recovery flow must distinguish these cases from a fresh device.
- Specification should distinguish an editable field from a setting supplied
  by the deployment, and a correctable field value from a file the app cannot
  parse without replacing it.
