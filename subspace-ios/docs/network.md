# Network

Requirement coverage: REQ-05 (and non-device REQ-09 tailnet leave).

`Subspace/Network` defines `EmbeddedNode` (unavailable in release builds until
the device-only `libtailscale` integration is added, with a debug-only fake),
`NetworkMode` persisted in
`UserDefaults`, `RouteSelector` implementing REQ-05's 3-second ordinary
networking probe and failure classification, and `NetworkController` observing
foreground and `NWPathMonitor` changes. `Subspace/Settings/SettingsView.swift`
presents the mode picker, active route, embedded node status and **Leave
tailnet** action. TLS continues to validate the original server name across
available routes.

Embedded mode never falls back to ordinary networking when its endpoint is
unavailable. The preference survives a transient node interruption and is
reset to Automatic only on an explicit successful leave. A cancelled probe is
not a connection failure: the cancelled check publishes and caches nothing.
Choosing Existing network or leaving the tailnet publishes ordinary routes at
once, before the next check runs, so no embedded route outlives either change.
Network selection is
not yet connected to the API or IRC clients; Settings explains that the choice
takes effect once the app connects.
