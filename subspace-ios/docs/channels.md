# Channels

Requirement coverage: REQ-07 and REQ-08.

The shared Rust core (`subspace-mobile-core::channels`) exposes `ChannelsClient`
and `ChannelsObserver` through UniFFI over `subspace-client-irc` and
`subspace-irc-core`. `ChannelsClient` owns a dedicated tokio-backed IRC
runtime and delivers `ChannelsSnapshot` updates (networks, buffers with unread
and mention counts, markup-rendered `IrcStyledRun` transcript lines and
reactions) to `ChannelsObserver`. Only its pump thread delivers snapshots, in
order, including the first one for a new observer; Swift callers must hop to
`@MainActor` before updating UI state. Creating a `ChannelsClient` throws
`RuntimeUnavailable` if its pump thread cannot start. `NetworkPath.ExistingNetwork` maps to
direct networking; `NetworkPath.Embedded` is rejected until embedded proxy
routing is wired.

The preview and UI tests use a fake service. They include channel and direct
message navigation, joining and leaving, and replies to messages with server
IDs. Keyboard navigation uses Command-Option-Up/Down, Command-Shift-U for
the next unread conversation, Command-Shift-M to focus the composer and
Command-Return to send. These controls are not connected to IRC yet.

Opening a conversation shows its newest line. While the transcript follows
the latest line, new lines keep it at the bottom, and the displayed buffer is
marked read whenever its bottom marker is visible. Scrolling up stops
following: new lines leave the reader's position unchanged and stay unread
until the reader scrolls back to the bottom or uses "Jump to latest message".
Loading earlier messages keeps the visible lines in place.

TLS networks use the verified direct route from `subspace-client-route`, so
certificate checks fetch nothing over the network (REQ-02). Without a CA
fingerprint, system trust is evaluated offline: a server must send its whole
chain. A configured CA fingerprint works only when the IRC server sends its
self-signed root certificate in the TLS chain. A missing root and a different
root fail closed with distinct errors, as does a hostname mismatch.
Network updates carry a generation, so an event from a retired connection
cannot restore state after its network ID is reconfigured.

Sending checks that the network is configured and connected and that a channel
is joined. The server buffer is not a conversation, so sending to it is refused
with `BufferNotJoined`. The async outcome is `Sent` after a full write, `Failed` for a
refused send, or `Uncertain` if the connection fails while the result is
unknown. A successful write does not prove the server delivered the message.
When the outcome arrives, `snapshot()` already holds the send's local echo or
error line.

Message text is sent as written, including a leading `/` or `//`, unless it
starts with a known IRC command. `/me` sends an action; other commands, such
as `/join`, are refused with `UnsupportedCommand`. Long or multi-line text is
split as Desktop's composer splits it, or sent as one `draft/multiline` batch
where the server offers it.

The shared `IssuesClient` can request a managed IRC login for a server. Its
`ManagedIrcCredential` is an opaque object with no `Debug` output: its password
is reachable only through `password()`, for SASL, and it reports its remaining
lifetime. Use the Swift cancellation wrapper and never log either the password
or the returned credential. The login is kept until shortly before it expires;
after a SASL failure, call `forgetIrcLogin` so the next request asks the API.
`retryIrcLogin` lets a reload skip a failure's back-off.
`RetryLater` means it is too soon to ask again, and `DeviceRevoked` is never
replaced by a kept login.
