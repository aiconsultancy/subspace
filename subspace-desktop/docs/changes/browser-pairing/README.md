# Pair a browser from Desktop

In **Settings › Headscale › Browser sign-in**, choose **Pair default browser**
to open the web app and pair it. Choose **Copy browser invite** to paste the
invite into another browser's pairing page. Desktop shows when its invite
has been used, replaced or expired. Each browser action creates a single-use
invite and replaces any pending invite for your account.
The device invite and refresh actions sit above the device list, beside the
controls for choosing whose devices to manage.

Desktop enrolment files also grant access to Headscale. The browser actions
issue a sign-in invite on its own. The default browser receives it through a
one-shot local form POST to the web app and makes its own device key.

Deployments with a separate address for the browser app can set the API's
`WEB_PUBLIC_ORIGIN`. Desktop reads the pairing address from the signed-in API.
That browser origin must route `POST /pair` to the API serving the web app.

## Verification

- Built the Desktop capture with a fictional account and inspected the Browser
  sign-in controls.
- Ran the Desktop pairing tests and Rust quality check, the web checks, and
  the API pairing tests with PostgreSQL and SQLite.
- Opened the native one-shot handoff in Chromium against the built web app and
  a local SQLite API. A second browser profile paired by pasting its invite.
  The API reported both invites as used.

![Headscale settings on main with the device actions below the list](evidence/browser-pairing-before.png)

![Headscale settings with browser pairing and device actions above the device list](evidence/browser-pairing.png)
