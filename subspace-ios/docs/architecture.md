# Architecture

SwiftUI screens live in `Subspace/App` and feature areas. Swift services will
own networking lifecycle, Keychain and Secure Enclave access, camera capture,
link handling and TailscaleKit integration. The shared Rust core will be
exposed through UniFFI in task 07. Keep device APIs and view presentation
separate. The state architecture is intentionally deferred to tasks 07/09;
this shell uses plain SwiftUI and Observation where state is needed.

The initial iPad layout uses a `NavigationSplitView`; iPhone uses a `TabView`.
Both begin in an unpaired placeholder state. Detailed list/detail flows and
keyboard shortcuts are subsequent implementation work.
