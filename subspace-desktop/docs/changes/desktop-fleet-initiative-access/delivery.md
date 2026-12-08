# Delivery

- The Channels tests cover keeping a fleet selected while changing
  initiatives and keeping the initiative when changing fleets.
- Client fixtures cover roster paging after a version change, and versioned
  initiative and project writes. The upload fixtures cover cleanup failure
  and explicit retry.
- The Headscale test matrix is tracked under SUB-92. Signed target builds
  and live coordinator paths have separate acceptance.

## Screenshot evidence

The captures use an isolated Desktop profile, a loopback Ergo server and
fictional Subspace API records. The before build uses
`376fa362c347dca0930f320e7a38a5b45a78fe64`.

- Channels navigator [before](evidence/channels-before.png) and
  [with separate fleet and initiative menus](evidence/channels.png).
- Projects toolbar [before](evidence/projects-before.png) and
  [with the membership actions](evidence/projects.png).
- [Initiative members](evidence/initiative-members.png) and
  [Project members](evidence/project-members.png) on synthetic rosters.

## Managed IRC

`CAPTURE_MANAGED_IRC=1` starts a loopback Ergo server that requires SASL
and uses the shipping IRC auth hook. The fixture API issues the password
and checks it when the hook calls back. Desktop selected the only
initiative and connected on the new profile. Ergo recorded creation of
the fixture account during sign-in.

![Channels connected to the managed loopback server](evidence/managed-irc.png)

`CAPTURE_MANAGED_IRC=credential-error` returns HTTP 503 for the initial
IRC sign-in. Channels presents the credential failure and **Reload**.
The message retains the last credential error through the wait before
the next request. The [first failure capture](evidence/managed-irc-error-before.png)
showed the manual setup prompt.

![Channels shows the managed IRC sign-in failure and Reload](evidence/managed-irc-error.png)
