# Pairing startup and private network access

## Intent

Help a new device connect without guessing which file is missing. A
workstation that already reaches the fleet over a private network can use
that route.

## Behaviour

- Embedded Headscale stays the default. If its profile is missing, the
  startup window names the profile and explains how to import an enrolment
  file. Startup failures can be selected or copied with **Copy details**.
- `pairing_transport: "system"` in `connection.json` selects the
  operating system's network explicitly. The device still pairs with the
  HTTPS API. It uses its existing device identity or a sign-in invite.
  An embedded profile error never switches the app to system routing.
- **Settings → Headscale → Create sign-in invite…** saves an invite for a
  device already on an authorised private network. **Create device
  invite…** still includes a Headscale enrolment key.

See [the connection file guide](../../subspace/connection-file.md#use-an-existing-private-network)
for the setup and network requirements.

## Checks

Process tests exercise a missing profile, explicit system routing and an
invalid embedded profile. A loopback HTTPS fixture checks that the app
saves the device after API confirmation and retains the invite when the
API redirects. Live enrolment on a private network was not exercised.

A shell test checks that **Copy details** puts the exact diagnostic on the
clipboard. The startup capture shows part of the diagnostic selected. Both
startup captures use the Kit's early-startup theme, which loads before the
app's theme.

![Startup error before and after](evidence/startup-review.png)

[Before capture](evidence/startup-before.png) ·
[After capture](evidence/startup-after.png)

![Device invites before and after](evidence/invites-review.png)

[Before capture](evidence/invites-before.png) ·
[After capture](evidence/invites-after.png)
