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

## Plugin setup and terminal access

Operators can set up the plugin directly from **Pair OpenCode Desktop…**.
The existing keyboard-accessible menu keeps the copy action and roster
available when setting up a different machine. It offers installation or an
update only on request. Restart OpenCode before copying a fresh link.
A CLI user can also [connect to one ship](../../../../integrations/opencode-fleet-pairing/README.md#connect-from-a-terminal).

The Web Space owns this state alongside the selected fleet. Opening the menu
checks the bundled GUI and the local OpenCode profile. A version match
needs no action. The installer checks the files again before replacement,
keeps the previous installation until the replacement succeeds and preserves
custom installations. The macOS packaging step builds the GUI with the
pinned Bun toolchain. Builds without the API omit it.

OpenCode requires the pairing service to use the installed plugin ID. The
main process and the window both use the ID supplied by the host. This keeps
the bundled plugin’s existing identity and lets the scoped npm package pair
under its own name. The regression test checks both registrations.

The installer tests cover a clean profile, upgrades, downgrades, edits,
links and separately configured installations. The plugin tests cover
confirmation, selection and the credentials passed to the CLI.

- [x] Decode JSONC string values before offering a bundled copy. Recheck
  the action before writing and swap bundled directories atomically on macOS.
  Retain the previous tree, including Finder metadata, outside discovery.
- [x] For the verified broken automatic npm cache, move the package aside
  on Update and leave resolution to OpenCode. Preserve custom profiles,
  pins and other caches. See [recovery](../../../../integrations/opencode-fleet-pairing/README.md#recover-a-stale-installation).
- [x] Explain the grant before CLI confirmation and print a revocation
  reference before selection. Check cancellation with a mock API. A future
  single-ship flow would require a new grant type and roster exchange.

## Package releases

The [release workflow](../../../../.github/workflows/publish-opencode.yml)
checks the package on pull requests. A maintainer can build a stable desktop
tag and inspect the tarball before publishing. Only the approved publish job
can request an npm identity. The [release guide](../../../../integrations/opencode-fleet-pairing/PUBLISH.md)
covers the first publication and subsequent releases.

## Screenshot evidence

- [Install the plugin and keep the fleet link available](evidence/opencode-plugin-review.png)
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

- [x] Rehearse packing, inspecting and installing the tarball in a clean directory.
- [ ] Initialise the npm package and verify trusted publishing on a later release.
- [x] Offer plugin installation and updates in the fleet pairing menu.
- [x] Verify both installation paths against the OpenCode 2.5.1 GUI endpoint.
- [x] Check ship selection and terminal authentication with local fixtures.
- [ ] Verify a live fleet pairing from the released app and CLI.
- [x] Add the fleet-aware Space and officer picker.
- [x] Provision operator-only Caddy routes and scoped sessions.
- [ ] Verify the signed app and routed WebView on a Headscale-connected fleet.

## Board checklist

| Area | OpenCode |
| --- | --- |
| Identity and registration | `officer-code` is the stable ID. A fleet profile registers the existing Web Board with its title and globe artwork. The Space owns no processes. |
| Layout | The shared Web Board workspace supplies the pane, aligned toolbar strip and status bar. The officer picker is a shared action button and native anchored menu. OpenCode owns the page layout. The Space has no list, navigator or inspector of its own. |
| Commands and states | The command palette offers the same officer choices as the picker. The **My Crew** toolbar action returns to the preferred ship. The shell can dismiss the menu, and the Web Board supplies loading, retry and sign-in states. |
| Settings and credentials | The private Headscale profile supplies the routes. The WebView session stays in memory. There are no Space-specific notification, background update or experiment settings. |
| Data and refresh | OpenCode stores and refreshes sessions on each ship. The Space remembers the last ship per fleet while it is open. The roster refreshes each minute in the active Space. The API stores each operator’s preference per fleet. The Subspace grant renews asynchronously. |
| Search, tools and context | Session search lives in OpenCode. The Space has no Subspace index, cross-board references, agent tools, cloud tasks or chat context. |
| Notifications | The Space owns no background actions that need badges or notices. |
| Help | The [Web Spaces guide](../../../spaces/web/help.md) covers the picker, and the [Headscale setup guide](../../../../docs/headscale.md#officercode) covers fleet installation. |
| Integration | The Space observes the shared Subspace API initiative catalogue. The OpenCode page has no native Subspace bridge or board contracts. |
| Links and diagnostics | The WebView is scoped to the officer's origin. The session interface reports failures without logging its grant. |
| Tests | The desktop tests exercise selection and native session handling. The paired API, Caddy and Linux installer checks verify the deployment paths. |

## My Crew

Open the ship’s roster and choose **Set My Crew to &lt;name&gt;**.
Use **My Crew** to return to that ship, then choose the repository and
existing session in OpenCode. The roster identifies a ship and crew member
but does not identify a unique session. The shortcut never starts a task.
To switch, select another member. **Clear My Crew** removes the shortcut.
The roster checks for changes every minute while the Space is active.
Every ship and session remains available to other operators.

If the ship only publishes names, its roster stays read-only. Pair the
workstation and check that the fleet publishes stable crew IDs before
setting a preference.

- [Choose a crew member from the roster](evidence/crew-set-review.png)
- [Save and clear the shortcut](evidence/crew-saved-review.png)

The Twilight Two captures use a fictional paired account, a two-ship
profile and simulated roster and save responses. They exercise the toolbar
and menus only. The fixture has no running OpenCode server.
