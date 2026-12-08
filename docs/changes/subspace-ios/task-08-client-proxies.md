---
from: delivery.md
status: draft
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
  against system trust, or the pinned CA alone. IRC's
  `accept_invalid_certs` and plaintext are refused on that route.

## Work

- [x] Accept an authenticated SOCKS5 route in both clients, keeping TLS
      verification against the original host name.
- [x] Tests against a local SOCKS5 fixture: host names and IPv6 addresses,
      a pinned private CA, a certificate for another host, refused and
      skipped credentials, plaintext and unverified certificates.

## Acceptance and verification

- [ ] Both clients' tests pass; Desktop's embedded network still works.

## Evidence

None yet.
