# Architecture

SwiftUI screens live in `Subspace/App` and feature areas. Swift services will
own networking lifecycle, Keychain and Secure Enclave access, camera capture,
link handling and TailscaleKit integration. Shared domain logic belongs in
`subspace-mobile-core`, exposed through UniFFI. Keep device APIs and view
presentation separate. The state architecture remains a deliberate design
decision; this shell uses plain SwiftUI and Observation where state is needed.

The initial iPad layout uses a `NavigationSplitView`; iPhone uses a `TabView`.
Both begin in an unpaired placeholder state. Detailed list/detail flows and
keyboard shortcuts are subsequent implementation work.
