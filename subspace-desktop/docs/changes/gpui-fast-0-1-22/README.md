# GPUI Fast 0.1.22

## Intent

Bring the published [nested child paint stack fix](https://github.com/longbridge/gpui-fast/pull/224)
into normal desktop builds. Deep paint trees in Channels can exhaust the
Windows UI thread stack when scroll layers are active.

## Dependencies

GPUI Fast 0.1.22 uses the GPUI Pre 0.3.16 support crates and Rust 1.100.
GPUI Kit, the vendored Base crate and GPUI WebView move to 0.13.0 so the
desktop, Framework and terminal workspaces share a compatible renderer.
The Base vendor keeps Subspace's text fixes. Editor imports also preserve
footnote definitions and raw HTML for round-trip editing. The editor restores
footnote definitions when it uses the published GPUI Base, including for pasted
Markdown. Published and patched builds also preserve unsupported HTML source.
Rich-text menus
collect the link destination before the native menu opens. Tree-sitter and Wry follow
the versions used by the toolkit, and Windows packaging lists the notices
for the verified WebView2 loader.

The desktop carries a small window adapter in nsh-platform-gpui 0.7.1
while nsh adopts GPUI Fast's asynchronous window API. The Windows build
keeps its 4 MiB UI stack reserve for the packaged retest. Failed native TSX
window opens clear the queued children and release the window ID for retry. The
Web Space import fixtures await the new window API.

The workspace locks also use serde_json 1.0.157, which addresses the two
RustSec advisories reported on the previous locked version.

## Validation

- [x] Resolve GPUI Fast 0.1.22 in all four workspace locks.
- [x] Apply Subspace's text patch to the published GPUI Base 0.13.0 archive.
- [x] Match the x64 WebView2 loader to the verified Microsoft SDK archive.
- [x] Verify that removing an opening parent also removes its queued TSX children.
- [x] Check the release licences and audit the Framework and desktop locks.
- [x] Run the Component Gallery browser tests.
- [x] Run the Markdown round-trip suite with the original GPUI Base 0.13.0 archive.
- [x] Check Channels Copy on the first character and the centre of a selection.
- [x] Compile the Web Space fixture tests and examples with `test-support`.
- [ ] Complete the desktop, Framework and terminal workspace checks.
- [ ] Exercise the published renderer in a Windows desktop build with scroll layers enabled.
