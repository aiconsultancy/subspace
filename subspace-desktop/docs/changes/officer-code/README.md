# OpenCode

## Intent

Give fleet operators direct access to officer and crew sessions by ship inside Subspace.

## Specification

- Register the macOS Space when a fleet profile lists OfficerCode addresses.
- Follow the active initiative and remember its fleet's last selected ship.
- Load the selected ship's OpenCode server in one scoped native WebView using a paired administrator session.
- Route operator HTTPS to the existing per-officer engine without sending its password to the desktop.

## Delivery

See the [Headscale setup guide](../../../../docs/headscale.md#officercode) for installer and profile configuration.

On fleets that offer native pairing, the OpenCode toolbar includes **Pair
OpenCode Desktop…**. Copy one fleet link there and paste it into the
[OpenCode Desktop extension](../../../../integrations/opencode-fleet-pairing/README.md).
The extension adds each offered ship as one named server. Its officer and crew
sessions share that server. In Subspace, **Ship** changes the server in the
embedded view, and **Crew** shows the selected ship's published roster.

The paired-device suite checks issuance, scope, demotion and revocation. The
Caddy regression exercises two officer origins and verifies that the OpenCode
request keeps its query while the authorisation request drops it. A local
browser run loaded the corresponding sessions through Caddy from two OpenCode
2.3.2 engines. The Ubuntu installer smoke test checks the generated service
and routing settings and verifies an idempotent upgrade.

## Screenshot evidence

- [OpenCode ship toolbar before and after](evidence/opencode-ship-review.png)
- [Crew roster changes when switching ships](evidence/opencode-crew-review.png)
- [One link for the fleet](evidence/opencode-pair-review.png)

The captures use fictional ship and crew rosters. The fixture exercises the
Subspace toolbar and menus without a live OpenCode engine.

Earlier views of the Space and its pairing control:

- [Spaces before OfficerCode](evidence/spaces-before.png)
- [OfficerCode with a fictional officer selected](evidence/officer-code.png)
- [Officer picker with the fictional roster](evidence/officer-picker.png)
- [Pairing toolbar before and after](evidence/pairing-control-review.png)
- [One link for the fictional five-officer roster](evidence/pairing-menu-review.png)

## Tasks

- [x] Add the fleet-aware Space and officer picker.
- [x] Provision operator-only Caddy routes and scoped sessions.
- [ ] Verify the signed app and routed WebView on a Headscale-connected fleet.

## Board checklist

| Area | OpenCode |
| --- | --- |
| Identity and registration | `officer-code` is the stable ID. A fleet profile registers the existing Web Board with its title and globe artwork. The Space owns no processes. |
| Layout | The shared Web Board workspace supplies the pane, aligned toolbar strip and status bar. The officer picker is a shared action button and native anchored menu. OpenCode owns the page layout. The Space has no list, navigator or inspector of its own. |
| Commands and states | The command palette offers the same officer choices as the picker. There are no additional Space shortcuts. The shell can dismiss the menu, and the Web Board supplies loading, retry and sign-in states. |
| Settings and credentials | The private Headscale profile supplies the routes. The WebView session stays in memory. There are no Space-specific notification, background update or experiment settings. |
| Data and refresh | OpenCode stores and refreshes sessions on each ship. The Space remembers the last ship per fleet while it is open. The Subspace grant renews asynchronously. |
| Search, tools and context | Session search lives in OpenCode. The Space has no Subspace index, cross-board references, agent tools, cloud tasks or chat context. |
| Notifications | The Space owns no background actions that need badges or notices. |
| Help | The [Web Spaces guide](../../../spaces/web/help.md) covers the picker, and the [Headscale setup guide](../../../../docs/headscale.md#officercode) covers fleet installation. |
| Integration | The Space observes the shared Subspace API initiative catalogue. The OpenCode page has no native Subspace bridge or board contracts. |
| Links and diagnostics | The WebView is scoped to the officer's origin. The session interface reports failures without logging its grant. |
| Tests | The desktop tests exercise selection and native session handling. The paired API, Caddy and Linux installer checks verify the deployment paths. |
