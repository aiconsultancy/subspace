# Channels

Requirement coverage: REQ-07 and REQ-08.

The shared Rust core (`subspace-mobile-core::channels`) exposes `ChannelsClient`
and `ChannelsObserver` through UniFFI over `subspace-client-irc` and
`subspace-irc-core`. `ChannelsClient` owns a dedicated tokio-backed IRC
runtime.

## Snapshot, changes and lines

`ChannelsSnapshot` carries networks and buffer metadata only: topic, joined
state, unread and mention counts, the newest line sequence and the
history state. It never holds transcript lines or member rosters. Call
`snapshot()` for overview metadata and `members(buffer_id)` when a buffer's
member roster is needed on demand.
`newest_seq` is `None` when the buffer holds no visible lines, otherwise the
last displayed line's identity, not a position. An arriving line's identity is
always greater than the previous newest, so a coalesced change can keep the
maximum.

Every buffer state carries an opaque `id` from the core. Names are
display-only: pass the `id` to `lines`, `mark_read`, `load_history`,
`send_message`, `react`, `unreact` and `part_channel`; never identify a buffer
by its display name. The client assigns the id the first time it meets the
buffer and keeps it for the client's lifetime. The shared IRC client gives a
buffer the first spelling it saw, so a channel joined as `#General` keeps its
id when the server later echoes `#general`. The client does not follow a query
partner's nick change for stored buffers: the renamed conversation opens a new
buffer with a new id, and the old buffer stays until the app forgets it.

`ChannelsObserver.on_change` receives coalesced `ChannelsChange` values:

- `reload` means the client dropped coalesced detail. Fetch `snapshot()` and
  every visible `lines()` window again instead of applying the change.
- `state_changed` means the snapshot is stale, including unread and mention
  counts. Buffer-only changes that do not alter snapshot metadata (reactions,
  member roster updates on existing buffers, and read markers that do not
  change unread counts) leave `state_changed` false and report only the
  affected buffer in `buffers`.
- `buffers` names the buffers whose lines changed, by opaque id, with each
  one's newest line identity (`None` when empty). Intermediate entries for a
  buffer are coalesced, so the newest identity wins. `reset` means lines were
  inserted before the end (history, backfill or around), so refetch the
  visible window instead of catching up with `After`. `changed_in_place`
  means held lines changed without a new one arriving, such as a reaction, an
  unread flag, members or a fold; refetch the visible window for that too.

Typing notices are not part of the snapshot, so neither a typing update nor
its expiry produces a change.

`lines(buffer_id, anchor, limit)` returns a window of styled
`IrcTranscriptLine` values with markup runs and reactions, in display order.
`seq` identifies a line; it does not order the transcript, because live lines
count up while history counts down and backfilled lines are merged by time.
`anchor` is `newest` for the latest lines, `before: seq` to page older display
lines, or `after: seq` to page newer ones. The window is sliced around the
position of the anchor line in the buffer, so an insertion in the middle
cannot shift it; an anchor no longer held, including a folded anchor line,
returns `AnchorNotFound`. `limit` is capped at 500. Fetching a window on
demand keeps the cost proportional to what the UI shows rather than to a
buffer's retained history.

Callbacks run in order on one delivery thread, never on the caller's thread
and never on the main thread; Swift callers must hop to `@MainActor` before
updating UI state. Reduction never waits for a callback: a slow observer only
delays later callbacks, and its pending changes coalesce so the latest one
wins. The client bounds that backlog by buffer count; beyond it, it sends a
`reload` instead of the details. Registering an observer delivers a `reload`
so it starts from current state, and shutdown stops delivery. Never use
`DispatchQueue.main.sync` from a callback: the main thread may join the
delivery thread on final release. Observers must not strongly retain their
`ChannelsClient`. Creating a `ChannelsClient` throws `RuntimeUnavailable` if
its runtime or either of its threads cannot start. `NetworkPath.ExistingNetwork` maps to
direct networking; `NetworkPath.Embedded` is rejected until embedded proxy
routing is wired.

The preview and UI tests use a fake service. They include channel and direct
message navigation, joining and leaving, and replies to messages with server
IDs. Keyboard navigation uses Command-Option-Up/Down, Command-Shift-U for
the next unread conversation, Command-Shift-M to focus the composer and
Command-Return to send.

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
root fail closed with distinct errors, as does a hostname mismatch. Plaintext
IRC is refused unless the host is loopback, where the test server listens.
Network updates carry a generation, so an event from a retired connection
cannot restore state after its network ID is reconfigured. Configuring the
same network ID twice is refused with `DuplicateNetworkId` and changes
nothing.

Sending checks that the network is configured and connected and that a channel
is joined. The server buffer is not a conversation, so sending to it is refused
with `BufferNotJoined`. The async outcome is `Sent` after a full write, `Failed` for a
refused send, or `Uncertain` if the connection fails while the result is
unknown. A successful write does not prove the server delivered the message.
When the outcome arrives, the visible `lines()` window already holds the
send's local echo or error line.

`ChannelsService.send` returns the matching `ChannelSendOutcome`, and the
screen treats a thrown error as `failed`. A sent draft is cleared. A
failed send keeps the draft and asks the reader to try again. An uncertain send
keeps the draft without offering a retry: the conversation shows that delivery
is uncertain, and Send stays disabled for that draft until it is edited. The
notice stays until the next send from that conversation.

The FFI rejects channel and nick names that are empty, start with `:` or
contain whitespace, control characters or commas. A channel key or username is
one IRC parameter: no whitespace, no control character, no leading `:` and not
empty when set; a realname may contain spaces but no control characters.
Autojoin entries take the shared `#channel key` form and both parts are
checked. `open_query` also refuses a channel-shaped target. Message text may
contain newlines but not a bare CR or NUL. A disconnect or part reason may
contain spaces but not CR, LF or NUL.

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
`ircServers(memberId:)` lists the IRC servers of the member's fleets as
Desktop's account networks find them: each distinct server once, named after
its fleets, and only over TLS or on loopback. Each carries Desktop's account
network ID for the member and the endpoint string the login calls take.
`RetryLater` means it is too soon to ask again, and `DeviceRevoked` is never
replaced by a kept login.

A network configured with `sasl: true` signs in as Desktop's managed networks
do. Before every dial, `ChannelsClient` asks the `IrcCredentialProvider` set
with `setCredentialProvider` for an `IrcIssuedLogin`, on a background thread.
The password never enters the network's configuration, so a new login does not
reconfigure or restart the network. The server must accept the login. On a
SASL failure (902, 904, 905 or 906) the connection quits before `CAP END`; a
server that registers it without accepting the login is left before anything
is joined. The provider then receives
`loginRefused`, where it should call `forgetIrcLogin`, and the network reports
`SignInRefused` until it redials with a fresh login after its back-off. A
provider error or a missing provider is retried with the same back-off.
Shutdown releases the provider.

## The app over the core

`CoreChannelsService` is the production `ChannelsService`. It registers a
`ChannelsObserver` that merges callbacks on the delivery thread, and runs all
synchronous Rust FFI reads (`snapshot`, `lines` and buffer actions),
presentation mapping and snapshot diffing on a background actor off
`@MainActor`, hopping to `@MainActor` only to publish a changed
`ChannelSnapshot`. It keeps one presented line window per conversation, by
opaque buffer ID; `ChannelBuffer.id` is that ID as a string, so a selection
survives a display-name change. A `reload` or `state_changed`
refetches the snapshot and drops the windows of conversations that are gone. A
buffer change with `reset` or `changed_in_place` refetches that window: its
newest lines, then older pages until it holds as many as the reader asked for.
Otherwise the window catches up with `after` from its newest line, page by
page, skipping any line it already holds, so each line appears once and in
order. An anchor the core no longer holds refetches the window. "Load earlier
messages" first shows older lines the core holds, and asks the server's
history only when it holds none. Send outcomes map one to one.

`ManagedIrcCredentialProvider` issues the SASL login for each dial from the
device-signed managed IRC credential: the nick is the account and the SASL
username is `<account>@<connection id>`. The connection ID is 16 random
lower-case hexadecimal digits, made once per installation and kept in the
Keychain. `issueLogin` waits for the API on the core's blocking thread, with a
30-second limit. `loginRefused` runs on a runtime worker, so it only queues
`forgetIrcLogin` on a serial queue; the next `issueLogin` waits for that queue
first, so a refused login is never reused.

`LiveChannels` runs Channels for one confirmed identity. The app's
`PairedSession` for that identity makes it and shuts it down; see
[the app session](architecture.md#app-session). It builds the device's `IssuesClient`, reads the fleets' servers, asks
one login of each for its account name and configures a SASL network for each
TLS server with the identity's pinned root, over the existing network. It
retries with back-off until that works, and decides whether to connect only
after its last wait, so no sign-in dials once the app is in the background. It
disconnects when the app moves to the background, not when it is only
inactive, reconnects when it is active again, and stops when the identity is
removed or replaced. Fixture mode uses `FakeChannelsService` and never builds
it.
