# Pairing startup and private network access

[Intent for in-app startup recovery](intent.md) ·
[Behaviour specification](spec.md) · [Delivery](delivery.md) ·
[External references](ext-refs.md)

## In-app setup

The startup window offers a device invite picker and an existing private
network form. Both let users save and continue without editing a file.

![Startup connection setup before and after](evidence/setup-review.png)

[Before capture](evidence/setup-before.png) ·
[Device invite form](evidence/setup-device-invite.png) ·
[Selected device invite](evidence/setup-device-selected.png) ·
[Existing private network form](evidence/setup-private-network.png) ·
[Headscale failure details](evidence/setup-headscale-failure.png)

## Intent

Help a new device connect without guessing which file is missing. A
workstation that already reaches the fleet over a private network can use
that route.

## Behaviour

- Embedded Headscale stays the default. If its profile is missing, the
  startup window lets the user import a device invite or select an existing
  private network. **Copy details** copies the startup diagnostic.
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
