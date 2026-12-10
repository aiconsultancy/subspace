# Channels

Requirement coverage: REQ-07 and REQ-08. IRC channels, direct messages,
sending and foreground catch-up are **not implemented yet**. The intended
shared protocol implementation is the Rust core exposed through UniFFI.

The preview and UI tests use a fake service. They include channel and direct
message navigation, joining and leaving, and replies to messages with server
IDs. Keyboard navigation uses Command-Option-Up/Down, Command-Shift-U for
the next unread conversation, Command-Shift-M to focus the composer and
Command-Return to send. These controls are not connected to IRC yet.

The transcript marks the displayed buffer read when its bottom marker is
visible, including when new unread content arrives while it remains visible.
Scrolling up preserves the reader's position and leaves new content unread.
