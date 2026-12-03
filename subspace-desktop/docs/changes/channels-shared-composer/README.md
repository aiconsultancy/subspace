# Shared Channels composer

## Intent

Give Thread replies the same attachment controls as the channel composer
and show where a dragged file will be attached.

## Spec and delivery

The channel and Thread editors use the same compact message and attachment
controls. Each draft has its own files. The paperclip, clipboard, and file drop
all add to the tray for the editor receiving the files. **Attach draft as
Markdown** converts the current draft. Oversized drafts can also be saved as
local files from either editor.

A file drag reveals **Drop files to attach** over the editor that will receive
the drop. The native Component Gallery has an interactive sample under
**Messaging**.

A reply with files sends its text and attachment references in one logical IRC
message tagged with the original thread's message ID. The thread's Commands
button opens the channel command list. Thread shows the file sharing notice
when the draft contains attachments. If the original message leaves loaded
history, the user can copy the draft text and save each prepared attachment
locally under **Unsent replies**.

If delivery is uncertain, the tray keeps the draft and watches for the
server's echo. **Recover draft** makes the text and files available for
an explicit retry. A provisional local echo does not clear the tray.
If a failed send arrives after you start a new message, the tray keeps
the earlier text with its attachments. Send or clear the current text
before choosing **Recover draft**.

## Activity near the composer

The channel caption shows agents working on requests from the current channel.
The caption above **Reply in thread** uses the same component and shows work
from the selected thread, including requests in its replies. Both captions
derive their text from trusted request progress and reserve their height while
empty. The channel caption also shows who is typing.

- [Before](evidence/activity-before.png) shows an active request with its
  progress visible only in the conversation.
- [After](evidence/activity-after.png) shows local activity above both editors.

## Thread reactions

Thread replies keep their reaction strip and controls in place through
connection changes. Choosing an emoji uses the existing IRC reaction send
checks. A refusal is shown after the choice. Regression tests toggle
reaction support, check the reply and control bounds, and exercise a refusal.

## macOS fixture evidence

- [Before](evidence/before.png) shows the former Thread composer beside the channel composer.
- [Channel drop target](evidence/channel-drop.png) highlights the channel editor.
- [Thread drop target](evidence/thread-drop.png) highlights the Thread editor.
- [Attachments in both editors](evidence/attached.png) shows a different file in each tray.
- [Component Gallery](evidence/gallery.png) shows the shared drop target in Messaging.

## Tasks and board checklist

- [x] Share the attachment intake, tray, and send path between the channel
  and Thread editors. Keep each draft and reply destination independent.
- [x] Check file drops in both editors, picker and Markdown conversion in
  Thread, and a file-only reply on the IRC wire in headless tests.
- [x] Capture the change and the interactive Component Gallery sample on
  macOS with fixture data.
- [x] Update [Channels Help](../../../spaces/irc/help.md#send-files-as-attachments),
  the [IRC developer guide](../../irc.md), and the
  [component catalogue](../../../../subspace-framework/docs/ui-components.md#shared-messaging-controls).

| Board integration | Channels and Component Gallery |
| --- | --- |
| Identity and registration | Not applicable because the existing board IDs, descriptors, artwork and lifetime are unchanged. |
| Layout and UI | The compact editor fits in the existing channel footer and Thread inspector and uses the board's existing text edge. The picker, commands, mentions, formatting and save actions use the existing controls and shortcuts. The shared drop target uses theme tokens and has an interactive Gallery card. |
| Settings and configuration | Not applicable because settings, connection configuration, secrets and feature flags are unchanged. |
| Data caching and refresh | Each draft owns its attachments. Uploads use the existing asynchronous API client and IRC send acknowledgement. The Gallery uses fixture data. Store and refresh changes are not applicable because no new persisted data or polling is introduced. |
| Search | Not applicable because the composer adds no indexed documents, search scope or cross-board references. |
| Agent tools, MCP and CLI | Not applicable because the change adds no tools, CLI commands or cloud tasks. |
| Chat context | Not applicable because the change adds no agent context. |
| Notifications and attention | Not applicable because the change adds no background notifications or badges. Upload progress and errors appear beside the draft. |
| Help and docs | The Channels guide describes the shared controls. The developer guide and component catalogue cover the implementation. |
| Communication with other boards | Not applicable because the editors use the existing Framework component API and add no contracts or shared state. |
| Links, logging and diagnostics | The existing upload flow handles attachments and errors. The change adds no external navigation or content logging. |
| Testing and evidence | Headless tests exercise the drop cue, file picker and IRC reply delivery. The macOS fixture captures show both panes and the Gallery. |
