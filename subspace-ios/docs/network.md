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
reset to Automatic only on an explicit successful leave. Network selection is
not yet connected to the API or IRC clients; Settings explains that the choice
takes effect once the app connects.
