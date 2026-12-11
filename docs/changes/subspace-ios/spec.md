---
from: intent.md
status: approved
created: "2026-12-08"
approval:
  by: Jack
  date: "2026-12-08"
---

# Specification: Subspace on iPhone and iPad

## Scope, terms, and notation

Behaviour of the first release of the Subspace iOS app, of Desktop's phone
pairing, and of the API contract change it needs. Requirements use REQ IDs;
acceptance examples cite them.

- **App:** the native Subspace app for iPhone and iPad in `subspace-ios/`.
- **Member:** a person with an account in a Subspace deployment.
- **Device identity:** the key and self-signed certificate a device registers
  when it redeems an invite. Requests are signed with it (SUB-74).
- **Pairing link:** a `subspace://pair` URL that carries everything the app
  needs to start pairing. The QR code Desktop shows encodes the same URL.
- **Embedded network:** a Tailscale node running inside the app, joined to
  the deployment's Headscale. Only the app's connections use it.
- **Existing network:** whatever private network the device already has,
  such as the Tailscale app, Cloudflare WARP or another VPN.
- **Fleet channel:** an IRC channel on a server that the API lists for the
  member's fleets.

## Requirements

### REQ-01: Pair a phone from Desktop

A paired Desktop offers **Pair a phone or tablet**. It creates an invite with
`POST /api/v1/me/pairing/invites` that expires in 5 minutes, then shows a QR
code and a **Copy link** button for the pairing link. The screen counts down
to expiry, offers a new invite when it expires, and shows **Paired** with the
device's label once `GET /api/v1/me/pairing/invites/{id}` reports it used
(REQ-03). Closing the screen cancels an unused invite (REQ-03).

When the Desktop itself uses the deployment's managed Headscale, the invite
includes a single-use Headscale pre-auth key. Otherwise it is a sign-in
invite, and the screen says that the device must already reach the private
network.

### REQ-02: Pairing link format

The pairing link is `subspace://pair#<fields>`, with fields in
`application/x-www-form-urlencoded` form inside the fragment:

| Field | Required | Meaning |
| --- | --- | --- |
| `v` | yes | Format version, `1` |
| `api` | yes | API origin, `https://host[:port]` |
| `invite` | yes | The `spair1.` invite |
| `exp` | yes | Invite expiry, Unix seconds |
| `control` | with `key` | Headscale coordinator URL |
| `key` | no | Headscale pre-auth key |
| `ca` | no | SHA-256 fingerprint of a private root certificate for the API and IRC |

The app rejects a link with an unknown version, a missing required field, a
non-HTTPS `api` or `control`, or an expiry in the past. Desktop never writes
the link to a log, a file or the clipboard history beyond the user's own copy.

`ca` is for deployments whose API and IRC certificates chain to a private
root. The fingerprint pins that root; it does not carry it. One `ca` covers
both, so the deployment issues both certificates from one private root
(D-00120-SUB). Desktop refuses to create a link when its profile names
different roots for the API and IRC, or an IRC root without an API root. When
it names only an API root, the link assumes IRC uses that root too, as
D-00120 requires. The deployment must send the root in the certificate chain
its servers present, so the phone can match it before sending any credential.
Where the servers do not send it, pairing stops with a message naming that
cause.

With `ca`, the phone trusts only that root for the API and IRC, on every route,
and never falls back to system trust. Without `ca`, the phone uses the iOS
system trust store only. Any failure of the check that applies stops pairing
before any credential is sent, and the message depends on the failure:

- With `ca`, if the chain ends without a self-signed root, the servers did not
  send the root. The app says that the deployment's administrator must configure
  the servers to send it, and that a new link will not help. A pinned link never
  offers to install a root. If the chain ends in a root other than the pinned
  one, the app says that the server's certificate is not valid, and that the
  administrator should check the server chain or the pin. Any other failure,
  such as an expired certificate or a wrong host name, gets that same plain
  message.
- Without `ca`, the app cannot tell a missing private root from an incomplete
  chain, since trust evaluation fetches nothing on any route, the direct one
  included. Any untrusted or incomplete chain gets the install-and-trust advice:
  the root comes from the deployment's administrator, never from the failed
  connection. Since the app cannot tell the two apart, the advice for an
  unpinned incomplete chain first tells the administrator to check the server
  chain before installing a root. By hand, the user also
  enables the root under Settings › General › About › Certificate Trust
  Settings; a root that device management installs needs no separate trust
  step. Any other failure, such as an expired certificate or a wrong host name,
  gets the plain message.

Deployments with publicly trusted certificates leave `ca` out.

A Desktop that trusts a private root only through the operating system's trust
store has no certificate to pin, so it creates a link without `ca`
(D-00121-SUB). Such a deployment must install the root on the phone, for
example through device management. The API is unchanged.

### REQ-03: API changes for phone pairing

- The API contract and `docs/headscale.md` allow the pairing link of REQ-02
  as the one place an invite travels in a URL, and only in its fragment.
- A member can cancel a pending invite they issued with
  `DELETE /api/v1/me/pairing/invites/{id}`. Cancelling an invite that has
  just been redeemed fails without revoking the new device.
- `GET /api/v1/me/pairing/invites/{id}` reports, once the invite is used, the
  redeeming device's ID and label.
- A request whose device signature and claims verify, but whose device has
  been revoked, is refused with a problem type that names revocation,
  distinct from an invalid or expired token. IRC sign-in failures stay
  generic: Ergo's authentication hook cannot carry a problem type.

Invite redemption, expiry and single use behave as before.

### REQ-04: Pair the app

The app opens a pairing link from the camera, from a scanned QR code in the
app, or from **Paste link**. It then:

1. With `key` present, joins the Headscale coordinator with that key as an
   embedded node and waits until the node is up.
2. Reads the device token profile from `GET /api/v1/pairing`.
3. Creates a P-256 key in the Secure Enclave, or in the Keychain where the
   Secure Enclave is unavailable (the simulator), and a self-signed
   certificate for it.
4. Saves the key reference and certificate as a pending identity in
   device-only Keychain storage, then redeems the invite with the label
   `<device model> (<device name>)`.
5. Confirms the identity with a signed `GET /api/v1/me`, promotes the
   pending identity and shows the member's name.

If redemption fails or its response is lost, the app follows the API's
redemption contract (`subspace-api/src/pairing.ts`). While the invite may
still be usable, it retries with the same invite and certificate, then checks
with a freshly signed `GET /api/v1/me`; a 200 confirms pairing. It asks for a
new link only when the API refuses the invite with the
`pairing-invite-unusable` problem type and a fresh `GET /api/v1/me`, signed
with the profile's audience and the device clock checked against the API's
`Date` header, still returns 401. Until then the pending identity survives
restarts, a new link does not overwrite it, and the app shows that it is
still confirming. A new link pairs with a new key; an abandoned pending key is
deleted only once a later pairing is confirmed. The app discards the invite
and pre-auth key once pairing is confirmed or abandoned. When the API then
refuses an invite, the app says the invite can no longer be used, since the
API does not say why.

Before any request, including the capability call and the Headscale join, the
app refuses a link once the device clock is more than 5 minutes past `exp`. A
refused link causes no API contact and stores nothing. The device clock is the
only clock the app has before its first API response, and the 5-minute
allowance covers drift between it and the API's clock. Before redeeming, the app
checks the link again against the API's `Date` header when that header is
readable: the link is expired once that time is more than 5 minutes past `exp`,
and the app then stops without redeeming. Expiry never stops a retry of a
pending redemption (same invite, same pending key), which follows the rules
below. Pairing to a second deployment is out of scope; pairing again replaces
the identity after confirmation.

A pending redemption continues after `exp`. Its retries use the same invite and
pending key and stop at the first definite answer. A definite answer is a 2xx,
or a 4xx other than 408 and 429. A network failure, a 5xx, a 408 or a 429 is
unknown and is retried. A definite `pairing-invite-unusable` settles the invite
and not the device; only then does the new-link rule above apply. Any other
definite answer, such as a 400 or a 409, does not end the attempt or discard
the pending key: the app continues by confirming with a signed
`GET /api/v1/me` within the budget. A `GET /api/v1/me` 401 alone never unlocks a
replacement link. Redemption retries and confirmation share one 15-minute
budget, measured on a clock that ignores wall-clock changes and started at the
first redemption request. When the budget runs out with the outcome unresolved,
whatever the redemption response, the app keeps the pending identity and key,
says that it could not confirm, and offers **Check again**, which starts a fresh
budget. The budget is not saved: after an app restart or a device reboot the
app starts with a fresh budget on launch and keeps the pending identity. When
the outcome stays unknown, the administrator-confirmed path in
`subspace-api/README.md`, section "Redeeming an invite", applies: an
administrator confirms that the original invite cannot be redeemed and that the
pending device is not active.

### REQ-05: Choose the network

Settings offers **Automatic** (default), **Existing network** and
**Embedded**.

- **Existing network** uses ordinary system networking only.
- **Embedded** routes every API and IRC connection through the embedded
  node. It is available only once the device has joined Headscale.
- **Automatic** first tries the API and each IRC server over ordinary
  networking with a 3-second timeout. It uses the embedded node only when a
  connection cannot be made: a DNS, connect or timeout failure. HTTP 401 or
  403, an IRC login failure or a certificate error never switch networks.
  It checks again when the app returns to the foreground or the network
  changes, and does not move a working IRC connection.

TLS always verifies the original host name. A link with `ca` checks only that
pinned root; a link without it checks system trust (REQ-02). Every route uses
the same check.

### REQ-06: Issues

A paired member can:

- List issues they can see, filtered by **Assigned to me**, project and
  state, with search by text.
- Open an issue and read its title, state, assignee, labels, project,
  parent, Markdown description and comments.
- Add a comment.
- Create an issue in a project with a title and Markdown description.
- Change an issue's title, description, state and assignee.

The app shows live changes from `GET /api/v1/updates` while it is in the
foreground. A write rejected for a stale version reloads the issue and
keeps the user's unsent text.

### REQ-07: Channels

A paired member can:

- See the fleet channels and direct messages on every IRC server the API
  lists for their fleets, with unread and mention counts.
- Read a channel or direct message with IRC formatting, links and reactions
  shown as Desktop shows them.
- Send messages and replies, and start a direct message with a member or
  agent.

The app signs in to each server with a credential from
`POST /api/v1/me/irc-credential`, using the SASL account
`<account>@<connection id>`. As on Desktop, the connection ID is 16 random
hexadecimal digits generated once per installation and kept in the Keychain;
it is not the API's device ID. The app renews the credential before it
expires.

### REQ-08: Reconnect and catch up

When the app returns to the foreground, or the network changes, it
reconnects to the API and to IRC as needed and fetches missed messages with
`draft/chathistory`. Messages appear once each, in order. The app keeps
recent history on the device so a channel opens before the connection is
back.

### REQ-09: Revoke a device

After the member or an admin revokes the device, the API refuses its next
signed request with the revocation problem type of REQ-03. Only then does the
app remove its identity and cached data, leave the tailnet and return to
pairing. An IRC sign-in failure never wipes anything: the app asks the API for
a fresh IRC credential, and acts only on the API's answer. Any other refusal,
such as an expired token, keeps the identity and data and retries with fresh
credentials.

The API removes a revoked device's Headscale node, so a device whose only
route is the embedded network may never hear the revocation. Unreachable
servers and network errors never wipe data: the app shows that it cannot
reach the deployment and keeps retrying. **Unpair** in Settings first asks
the API to revoke the device when it can reach it, then removes the app's
data either way, so it also works with no network; when the API could not be
reached, it tells the member to revoke the device from Desktop. The
member's other devices keep working.

The member may also leave the tailnet from Settings with **Leave tailnet**,
after a warning that rejoining needs a new pre-auth key and that a deployment
reachable only through the tailnet becomes unreachable. Revocation and
**Unpair** also leave the tailnet.

### REQ-10: iPad

On iPad the app uses a sidebar with Channels and Issues, a list and a
detail pane, and supports Split View, Stage Manager, external keyboards and
these shortcuts: ⌘1 Channels, ⌘2 Issues, ⌘K jump to a channel or issue,
⌘N new issue, ⌘↩ send.

### REQ-11: Shared Rust and unchanged Desktop

The IRC protocol client, the IRC state that Desktop's Channels view uses,
the issue models and filters, the API client and device signing are one
Rust implementation used by both Desktop and the app. Desktop's Channels
and Issues behave as before, and its existing tests and checks pass.

### REQ-12: Secrets

The device key never leaves the device. No invite, pre-auth key, IRC
password or device token appears in logs, crash reports, analytics or
backups. App data uses `NSFileProtectionComplete` where it holds messages or
issues.

## Acceptance examples

| ID | REQ | Example | Passes when |
| --- | --- | --- | --- |
| A-01 | 01, 02, 04, 05 | On cellular with Wi-Fi off, scan the Desktop QR code on a fresh install for a Headscale deployment. | Pairing completes with no VPN prompt and no Tailscale app; the app shows the member's name; Desktop shows **Paired** with the device label. |
| A-02 | 01, 04, 05 | With the Tailscale app connected, scan a sign-in invite from a Desktop on the existing network. | The app pairs without starting an embedded node and Settings shows **Existing network** in use. |
| A-03 | 02, 04 | Open a link whose `exp` is more than 5 minutes before the device clock, then one that was already used. | The first is refused before any request, with no API contact and nothing stored. The second reports that the invite can no longer be used and leaves no active identity. |
| A-04 | 02 | Open a link with `v=2`, or with `api=http://…`. | The app refuses it and stores nothing. |
| A-05 | 05 | In Automatic, reject the API with 401 over the existing network. | The app reports the sign-in failure and does not start the embedded node. |
| A-06 | 06 | Comment on an issue, create one, then change its state while Desktop shows it. | Both clients show the changes; Desktop shows them live. |
| A-07 | 06 | Edit an issue's description while Desktop changes it first. | The app reloads the issue and keeps the unsent text. |
| A-08 | 07 | Send a message in a fleet channel. | A second client shows it from the member. |
| A-09 | 08 | Lock the device for 10 minutes while others post, then unlock. | The missed messages appear once each, in order. |
| A-10 | 08 | Switch from Wi-Fi to cellular with a channel open. | The app reconnects and no message is lost or repeated. |
| A-11 | 09 | Revoke the device from Desktop. | The app returns to pairing with its data removed; Desktop keeps working. |
| A-12 | 10 | On iPad with a keyboard, use ⌘K to open an issue and ⌘↩ to send a message. | Both work in Split View and in Stage Manager. |
| A-13 | 11 | Run Desktop's existing tests and checks after the refactor. | They pass, and Channels and Issues behave as before. |
| A-14 | 12 | Search logs and a crash report after pairing and sending messages. | No invite, pre-auth key, IRC password or device token appears. |
| A-15 | 04 | Drop the redemption response after the API has committed it; separately, return 401 from `GET /api/v1/me` once before the redemption commits. | The app retries with the same invite and certificate and finishes pairing in both cases, keeping the pending identity across a restart in between. If the response is lost near `exp`, pairing still ends in REQ-04's outcome, never an expiry message. A redemption still uncommitted after `exp` keeps retrying until the API answers definitively; if the budget runs out with only unknown answers, the pending key is kept and the app offers Check again and the administrator recovery in REQ-04. |
| A-16 | 09 | Let the IRC password and the device token expire while offline. | The app keeps its identity and data and reconnects with fresh credentials. |
| A-17 | 02 | Pair with `ca` set against servers that do not send the private root. | Pairing stops before sending any credential, and the app says the administrator must configure the servers to send the root; a new link does not help. |
| A-18 | 01, 03 | Close the Desktop pairing screen before the phone redeems. | The invite is cancelled and the phone's later redemption is refused. |
| A-19 | 09 | Revoke a phone whose only route is the embedded network while it is offline, then bring it online. | The app shows it cannot reach the deployment and keeps its data; **Unpair** removes the data without the network. |

## Revisions

- 8 December 2026, after the first model reviews: REQ-03 gains the member
  invite cancellation, redeemed-device details and a revocation problem type
  that REQ-01 and REQ-09 need. REQ-02 states how a private root is matched.
  REQ-04 recovers a lost redemption response. REQ-07 defines the IRC
  connection ID. REQ-09 wipes data only on a definitive revocation. Added
  A-15 to A-18. These refine the approved behaviour; the owner is asked to
  confirm them. A second round after the re-reviews: revocation is reported by
  the API only (not over IRC), lost-response recovery follows the API's
  redemption contract, expiry allows the clock tolerance, an embedded-only
  device that cannot be reached keeps its data with a local **Unpair**, and
  A-19 was added. A third round: one rule for when to ask for a new link
  (typed refusal plus a checked `GET /api/v1/me` 401), a fixed 5-minute skew
  allowance for the local expiry check, deletion of an abandoned pending key
  only after a later pairing is confirmed, and **Unpair** revoking through the
  API when reachable.
- 9 December 2026: owner decisions D-00120-SUB and D-00121-SUB on `ca`, and
  the trust rules that follow from them, are in REQ-02 and REQ-05. The API is
  unchanged.
- 11 December 2026: the owner kept the manual **Leave tailnet** in Settings,
  with its warning about the pre-auth key; REQ-09 now describes it.

## Exclusions and unresolved decisions

Excluded: push notifications, Decisions, Projects, Documents, the Fleet
Console, GitHub and other Spaces, file uploads, Android and pairing to more
than one deployment.

Accepted as written when the owner approved the specification on 8 December
2026 ("go and implement this intent"):

1. **Minimum iOS 18.** TailscaleKit's project defaults to 18.1, and iOS 17
   is the floor for `URLSession` SOCKS5 support.
2. **Link fields** as in REQ-02, carrying a CA fingerprint rather than the
   certificate, with the rest of the network profile fetched after joining.
3. **Automatic network rules** as in REQ-05, including the 3-second timeout.
4. **Invites:** a phone invite revokes a pending browser invite, as the API
   does today (one pending invite per member). The alternative is an API
   change to allow one pending invite per kind.
5. **iPad shortcuts** as in REQ-10.
6. **P-256 key in the Secure Enclave** for the device identity, rather than
   Desktop's Ed25519, since the Secure Enclave does not support Ed25519. The
   API already accepts ES256.

Open, to be answered by the embedded Tailscale experiment before the
embedded pairing work starts. It does not block the other requirements:

7. **Name resolution on the embedded node.** Desktop's helper maps each
   allowed `host:port` to a private address from its network profile. The
   app must reach the API before it can fetch any profile. Either the
   embedded node resolves the API and IRC names through the tailnet's DNS
   (Headscale split DNS or MagicDNS), or the link must also carry the API's
   private address. The experiment checks which works against a test
   Headscale deployment.
