---
from: delivery.md
status: completed
created: "2026-12-08"
approval:
  by: null
  date: null
depends-on:
  - task-01-api-client-split.md
work-items: []
---

# Task 08: SOCKS5 routes for the clients

## Objective and coverage

Let the IRC and API clients reach their servers through the host's loopback
SOCKS5 proxy, as the embedded Tailscale node offers one. Covers the client
side of REQ-05.

## Scope and prerequisites

`subspace-desktop/clients/route` (new, GPUI-free), and the proxy code in
`subspace-desktop/clients/irc` and `subspace-desktop/clients/subspace-api`.

## Decisions

- **SOCKS5 is the only new client seam.** libtailscale's loopback gives a
  SOCKS5 endpoint with a username and password, which change when the node
  restarts. A stream factory for connections the app opens itself is
  deferred: nothing in the app needs it while the node offers SOCKS5.
- **The route is a value, not a setting.** The host gives a `Route` (direct,
  or SOCKS5 with an optional pinned CA) to each IRC network's configuration
  and to each new API client. Nothing about SOCKS5 is global, so Automatic
  can choose per connection, and a mode change or node restart takes effect
  on the next connection or client. Desktop's CONNECT helper stays a
  set-once global, used only on the direct route, and is unchanged.
- **One handshake.** The clients share a small RFC 1928 and RFC 1929
  handshake that offers only a username and password, refuses a proxy that
  picks another method, sends the host name for the proxy to resolve, and
  reports typed failures: the proxy unreachable, the credentials refused,
  the server unreachable from the proxy, or an invalid reply. The libraries'
  own SOCKS support offers "no authentication" too, or takes the
  credentials only inside a proxy URL.
- **Transports.** IRC uses the handshake on its Tokio connection. The API's
  blocking agent uses it through ureq's connector chain, with a resolver
  that only returns the proxy, so no name is resolved on the device.
  reqwest takes no connector of its own, so the issue update stream on a
  SOCKS5 route is one HTTP/1.1 connection through hyper; the direct route
  keeps reqwest.
- **TLS is required** on a SOCKS5 route and verifies the original host name
  or IP address against system trust, or the pinned CA alone. IRC's
  `accept_invalid_certs` and plaintext are refused on that route.
- **Trust evaluation fetches nothing.** Apple's trust evaluation may fetch
  missing intermediates or revocation data over the network, which would
  leave the route. On a SOCKS5 route without a pinned CA, the route crate
  evaluates system trust itself with `SecTrustSetNetworkFetchAllowed`
  off, since rustls-platform-verifier has no such switch; a server that
  does not send its whole chain then fails. A bundled root list such as
  webpki-roots would avoid the system altogether, but its licence
  (CDLA-Permissive-2.0) is outside the desktop's licence policy and it
  would ignore roots the user installed. Desktop's direct route keeps the
  platform verifier. All three transports (IRC, the blocking API agent and
  the update stream) use the route crate's TLS, so the blocking agent does
  its own TLS in ureq's connector chain.
- **A refused route stays refused.** When the proxy refuses the
  credentials or answers outside the protocol, the route's `Socks5` value
  and its clones fail at once from then on, without contacting the proxy,
  pooled connections included: IRC stops retrying, API reads return
  `Error::ProxyRefused` (`Error::is_unreachable` covers it with
  `Network`), comment and issue writes report that nothing was sent, and
  the update stream stops. The host supplies a new route, as after a node
  restart, and builds new clients on it. A stream the proxy will never
  carry (RFC 1928 replies 2, 7 and 8) stops and gives way to polling
  without refusing the route.
- **Route changes keep IRC links.** Configuring a network again with only
  a new route keeps its current link; the next dial takes the new route.
  A network that failed or is waiting to retry, and connects
  automatically, dials at once; one the user disconnected stays so.

## Work

- [x] Accept an authenticated SOCKS5 route in both clients, keeping TLS
      verification against the original host name.
- [x] Tests against a local SOCKS5 fixture: host names and IPv6 addresses,
      a pinned private CA, a certificate for another host, refused and
      skipped credentials, plaintext and unverified certificates, a refused
      route not retried (a pooled connection included), writes on a refused
      route, a stream the proxy will not carry, a stream that goes silent,
      a slow proxy within the request budget, a route change that keeps an
      IRC link, and one that wakes a failed network.
- ~~[ ] Deferred to task 10: a routed pairing agent, and a typed failure
      kind for Automatic. See
      [task 10](task-10-ios-network.md#rust-follow-ups-from-task-08).~~
      Moved to [task 10](task-10-ios-network.md#rust-follow-ups-from-task-08).

## Acceptance and verification

- [x] Both clients' tests pass (the PR's local run: route crate 19, IRC
      library 343, API library 530). ~~Desktop's embedded network still
      works~~, moved to [task 10](task-10-ios-network.md#acceptance-and-verification).

## Evidence

Merged in #225. The PR's local runs record 19 tests in the route crate, 343
in the IRC library and 530 in the API library, 892 in all, passing. After
merging main in #227 the PR records 925 passing across the three test suites.
The SOCKS5 tests of the route crate and of the IRC and API clients run against
the in-process fixture `subspace-proxy-fixture`. Clippy with `-D warnings`,
`mise run ios-check`, Desktop's `make check` and `mise run quality` (0 findings)
passed (PR body). Not verified: a live libtailscale endpoint, user-installed
roots on a device, and the unpinned path off Apple. The embedded-network check
and the deferred items are in task 10.
