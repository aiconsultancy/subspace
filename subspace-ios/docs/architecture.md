# Architecture

SwiftUI screens live in `Subspace/App` and feature areas. Swift services will
own networking lifecycle, Keychain and Secure Enclave access, camera capture,
link handling and TailscaleKit integration. Shared domain logic belongs in
`subspace-mobile-core`, exposed through UniFFI. Keep device APIs and view
presentation separate. The state architecture remains a deliberate design
decision; this shell uses plain SwiftUI and Observation where state is needed.

`core/` is the independent Rust workspace for shared domain logic, exposed to
Swift through UniFFI and an XCFramework. `make core` lets Cargo rebuild shared
inputs and regenerates bindings and the XCFramework when needed. Project,
build, test and check targets run it first. Pairing secrets stay in a single
shared `Secret` allocation inside `PairingSecrets` and are exposed only via
`exposeInvite` and `exposeKey`, which
return a fresh `String` on each call. Callers must move those strings straight
into the Keychain and never log or retain them elsewhere.

The initial iPad layout uses a `NavigationSplitView`; iPhone uses a `TabView`.
Both begin in an unpaired placeholder state. Detailed list/detail flows and
keyboard shortcuts are subsequent implementation work.
