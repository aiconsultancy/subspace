# Network

Requirement coverage: REQ-05 (and non-device REQ-09 tailnet leave).

`Subspace/Network` defines `EmbeddedNode` (with `FakeEmbeddedNode` until the
device-only `libtailscale` integration is added), `NetworkMode` persisted in
`UserDefaults`, `RouteSelector` implementing REQ-05's 3-second ordinary
networking probe and failure classification, and `NetworkController` observing
foreground and `NWPathMonitor` changes. `Subspace/Settings/SettingsView.swift`
presents the mode picker, active route, embedded node status and **Leave
tailnet** action. TLS continues to validate the original server name across
available routes.
