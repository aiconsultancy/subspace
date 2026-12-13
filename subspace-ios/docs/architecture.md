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

## App session

`AppSession` is the one owner of the paired identity. It follows
`PairingModel`'s confirmed identity on every state change, and for each
identity makes one `PairedSession`, which owns the services made for it:
`LiveChannels`, and the Issues workspace where an Issues service exists. When
the identity goes or is replaced, the old `PairedSession` shuts down as a unit
before the new one starts: after that, no
service made for the old identity sends a request or changes what the app
shows. `RootView` switches on the session's state and gives the paired shell
the session's ID, so SwiftUI discards the old identity's views too.

A service that sees a device revocation reports it to the session, and a report
from an ended session is dropped. The report only runs the identity check;
whether to wipe stays with `PairingModel`. The session also runs the check on a
return to the foreground, starts the stored identity's services before the
launch check and keeps tracking the scene phase while unpaired, so a session
made later connects only while the app is active.
