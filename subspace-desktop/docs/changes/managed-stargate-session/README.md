# Managed Stargate sessions

Desktop connects to a fleet's managed Stargate read route using the current
Subspace account. It confirms the service origin through the API and renews the
read session before expiry. Native fleet reads and the built-in Fleet Console use
the same account session. When the API withdraws managed access, Desktop clears
the session and keeps that fleet closed. Standalone connections still use their
saved tokens.

The API response identifies the origin bound to the session. Desktop requires it
to match the registered HTTPS origin and keeps operator HTTPS routing in force.
See [connection file setup](../../subspace/connection-file.md#configure-embedded-headscale)
when migrating an operator profile.

The fleet-client tests cover origin and expiry validation, renewal, and refusing
fallback after the API withdraws access. Fleet Console tests cover the bearer and
the case where a managed connection has no session. The API pairing suite checks
that the returned origin is accepted by the gateway's session check.
