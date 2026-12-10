# nsh-platform-gpui 0.7.1 window adapter

This directory contains the published Apache-2.0 crate from
[nsh commit f78eace7](https://github.com/longbridge/nsh/tree/f78eace7af23a9c1c72605c7ee46204f57f3e8e6/crates/gpui/nsh-platform-gpui).
The original crate archive has SHA-256
`eeaf10de539ba7f877201f506c8884a3d0a0678123b976ad339edd37ee2f6e4b`.
[LICENSE-APACHE](LICENSE-APACHE) comes from that commit.

The desktop workspace selects this copy while nsh updates to GPUI Fast's
asynchronous window API. The patched crate requires GPUI Fast 0.1.22 or
later. The adapter awaits each open on GPUI's foreground
executor and attaches the native window only while its owner is mounted.
Nested windows wait for the parent opening to finish so placement and
modality can use its native handle. A failed open cancels queued descendants
and releases the failed window ID before reporting closure. Windows show after
native attachment applies their attributes and ownership. The standalone
launcher and the embedding test await the same API.

The [Pacifico test font](tests/fonts/Pacifico-Regular.ttf) and its [OFL](tests/fonts/OFL.txt)
come from `examples/gallery/fonts` at the same commit. The font is only
compiled into the vendored crate’s tests.

The web view's `redacted_url` (`src/native/web.rs`) logs only a URL's scheme
and host. Anything after the host, including its path, query, fragment and
userinfo, becomes `<redacted>`, since any of them can carry a secret. Opaque
URLs keep only their scheme and no-scheme strings are replaced entirely, as
upstream does.
