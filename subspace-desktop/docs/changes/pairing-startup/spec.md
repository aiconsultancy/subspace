---
from: intent.md
status: approved
created: "2026-12-07"
approval:
  by: Requester
  date: "2026-12-07"
---

# Specification: Set up the desktop connection at startup

## Scope and terms

A **device invite** includes the Headscale enrolment needed for Subspace to
join the private network. A **sign-in invite** pairs Subspace on a device
that already has private network access. Neither invite grants access beyond
the deployment's existing rules. The connection address is the deployment's
HTTPS API address. A device identity belongs to an API origin, not to a
particular route.

The diagram shows successful setup. The requirements below cover invalid
input, failed saves and conditions the window cannot fix.

```text
┌───────────────────┐  Fix here  ┌────────────────────┐    Save    ┌───────────────────┐
│  Startup paused   │───────────▶│  Connection setup  │───────────▶│     Workspace     │
└───────────────────┘            └────────────────────┘            └───────────────────┘
```

## Requirements

### REQ-01: Pause only where there is something to set up

On paired desktop startup, offer a setup action when the user can fix the
problem by choosing a route, importing the right invite, or correcting a
setting this window owns. Missing Headscale setup and missing, invalid or
refused invites belong here. Explain the problem next to the action. For a
condition with no supported local fix, explain what is blocking startup
without suggesting that the user edit a valid file. Do not add a standalone
retry button or open an unauthenticated fleet workspace. Successful desktop
launches and the command-line flow stay unchanged.

### REQ-02: Import a device invite

Offer **Import device invite…**. Open the native file picker and show the
selected file's name and API destination before the user saves. Do not show
the key or code. If the file is invalid, of the wrong kind, or conflicts with
the effective deployment settings, explain the conflict in the setup window
and do not write it. Preserve the default Headscale route for people who have
not made a different choice.

### REQ-03: Set up an existing private network

Offer **Use an existing private network…** for a device that already has an
authorised route to the deployment. Show the current API address, let the user
correct it if locally editable, and otherwise say where it is set. Require
HTTPS and keep existing certificate verification. If this device already has
a readable paired identity for that API origin, do not require a new invite.
Otherwise offer **Choose sign-in invite…** and explain where to get one.
Selecting this route must be explicit; an embedded failure must not select it.

### REQ-04: Correct settings without a file editor

Show the current values that can be recovered and let the user edit the
relevant address or route. Do not offer an identity provider selector or
override an environment variable or deployment-managed setting. Preserve
unrelated entries in a parseable connection file. If the file cannot be
parsed, explain the replacement and preserve the original as a backup before
replacing it, only with the user's confirmation. If the app cannot preserve
the original safely, show the problem and leave the file unchanged.

### REQ-05: Save and continue safely

**Save and continue** is the primary action for a valid setup change. A
successful save continues startup with the chosen settings for the same
profile, including any required restart, without sending the user to a
terminal. Cancelling or failing validation does not save changes. An
interrupted save must not strand the user with a partial setup that the window
cannot recognise. Accept a transferred invite through the picker and store
its private copy without requiring the user to set file permissions.

Do not create a pending device identity before accepting a usable invite for
a fresh pairing. Retain a pending identity needed to recover a partially
completed pairing. Preserve identities belonging to other API origins.
An unreadable saved identity is a blocking condition: do not replace it.
**Copy details** keeps the diagnostic selectable and copyable but never
includes invite codes or keys. **Quit** remains available as a secondary
action while the window has a supported fix.

## Acceptance examples

| Situation | Observable result |
| --- | --- |
| A new device has no Headscale profile and receives a valid device invite | Import in the startup window, see the destination, save and reach the workspace without a terminal. |
| A new device has an authorised system route and receives a sign-in invite | Choose the route and file in the window, save and pair over HTTPS without starting embedded Headscale. |
| The selected API origin already has a paired identity | Switching to an existing network route does not require another sign-in invite. |
| An operator pins the API address, and the chosen invite names another origin | Show the pinned address and its source. Refuse the conflicting import without saving or sending the invite. |
| The person corrects a bad address, or confirms replacement of malformed settings | Keep unrelated parseable settings, or preserve the malformed file as a backup. Declining replacement leaves its bytes unchanged. |
| Startup has no invite, a pending identity, or an unreadable identity file | No invite alone does not create an identity. A pending identity can be recovered without creating a second one. An unreadable identity file is left unchanged. |
| The person chooses the wrong invite, cancels the picker or receives an invite rejection | Leave a usable setup window. Do not disclose the invite, change routes automatically, or require hand editing a file. |
| The current problem has no fix offered by setup | Give a copyable diagnostic without presenting an inapplicable edit or standalone retry. |

Verify the first two cases through the actual startup window with isolated
fixtures. Verify file preservation, unchanged identities, and rejected
inputs by reading the profile back after the interaction.

## Exclusions and unresolved decisions

This covers the startup connection form for paired Subspace. General
settings, runtime reconnect and offline use remain outside scope. The
recovery flow does not delete or reset device identities. If replacing
existing Headscale network files is required, the replacement must be tied
to an explicitly selected device invite and must not change device identity.
Review this specification before selecting how to implement save and resume.
