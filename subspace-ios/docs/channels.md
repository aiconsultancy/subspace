# Channels

Requirement coverage: REQ-07 and REQ-08. IRC channels, direct messages,
sending and foreground catch-up are **not implemented yet**. The intended
shared protocol implementation is the Rust core exposed through UniFFI.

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
