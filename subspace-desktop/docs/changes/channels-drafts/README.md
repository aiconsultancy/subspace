# Resume a draft in Channels

## Intent

The channel composer links to its last unfinished thread. A person working
across several channels needs to find any unfinished reply or message
without visiting each channel.

## Behaviour and delivery

**Drafts** sits under Comms in the navigator. With the navigator hidden
it moves to the conversation toolbar. It counts unsent messages, private
messages and replies, including those with only files attached. The list
opens in conversation order, with the most recently opened reply first in
each conversation. Type to filter or use a digit, the arrow keys and Enter.

The picker in `spaces/irc/src/view/drafts.rs` reads preview text only when
opened. Slash commands show as **Command**. Selecting a draft rechecks the
editor identity and uses the existing dock and thread actions. It leaves
the text, selection, cursor and tray in their original editor. A missing
thread opens recovery under **Unsent replies**. Closing a conversation or
ending the session ends its drafts as before.

## Board checklist

- [x] Reuse the Channels registration, navigator, shared menu, toolbar
  overflow, command palette, dock, conversation and thread editors.
- [x] Keep the navigator text edge and the saved inspector preference.
  Resuming a thread explicitly opens the inspector and pins that thread.
- [x] Show an empty menu hint and hide command arguments in previews.
- [x] No changes to registration, identity, network settings, storage,
  search indexing, notifications, links, contracts or tooling. Drafts are
  transient local edits, so no remote API, logging or agent access applies.
- [x] Update [Channels help](../../../spaces/irc/help.md) and the
  [developer guide](../../irc.md).
- [x] Cover text previews, cursors, filters and files with fixture tests.

## Verification

Run the Channels tests with `cargo test --locked -p subspace-irc-board`.
The composing tests keep two replies and a channel message open together,
filter down to the first reply and type into each retained selection. A
second test changes channels, reopens a draft and clears it. The
attachment test reopens a file-only reply and checks its reply tag through
to the server echo.

## Fixture captures

![Open Drafts from Channels](evidence/nav.png)

[Before](evidence/before.png) · [After](evidence/after.png) ·
[Comparison spec](evidence/nav.json)

![Resume a message or reply](evidence/menu.png)

[Full picker](evidence/drafts.png) · [Picker spec](evidence/menu.json)

The local [Channels fixture](../../capture.md) uses Twilight Two, a
1440 × 900 window and the Aurora history with `--thread`. Open **Navigation
console**, choose **Lark** and start a message. Open the **Done** thread,
start a reply, then open **Drafts**. Choose the reply and keep typing.
The message and its own cursor stay in the main composer.
