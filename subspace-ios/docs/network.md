# Network

Requirement coverage: REQ-05. **Leave tailnet** in Settings goes beyond REQ-09,
which leaves the tailnet only after a revocation; the maintainer is asked to
confirm it.

`Subspace/Network` defines `EmbeddedNode` (unavailable in release builds until
the device-only `libtailscale` integration is added, with a debug-only fake),
`NetworkMode` persisted in
`UserDefaults`, `RouteSelector` implementing REQ-05's 3-second ordinary
networking probe and failure classification, and `NetworkController` observing
returns from the background and `NWPathMonitor` changes.
`Subspace/Settings/SettingsView.swift` presents the mode picker, active route,
embedded node status and **Leave tailnet** action. TLS continues to validate the
original server name across available routes.

The embedded node runs only when a route needs it. Existing network never
starts it. Embedded starts it when routes are chosen. Automatic starts it only
after a server fails with a DNS, connect or timeout error, then waits for its
endpoint. An endpoint counts only while the node is joined. API probes use the
probe timeout and an ephemeral session that does not follow redirects.

Embedded and **Leave tailnet** depend on tailnet membership, not on whether the
node is running, so a joined device whose node is stopped or failing can still
choose Embedded or leave. Embedded mode never falls back to ordinary networking
when its endpoint is unavailable. The preference survives a transient node
interruption and becomes Automatic after any successful leave, including one
that finishes after Embedded was chosen. The mode rows are disabled while a
leave runs.

A cancelled probe is not a connection failure: the cancelled check publishes
nothing. A working IRC connection keeps the route the controller last
published for it. Choosing Existing network or leaving the tailnet publishes
ordinary routes at once, and choosing Automatic never shows a route as
unavailable, so no embedded or unavailable route outlives the change. A
successful refresh clears the last error, which Settings announces to
VoiceOver.

Network selection is not yet connected to the API or IRC clients; Settings
explains that the choice takes effect once the app connects.
