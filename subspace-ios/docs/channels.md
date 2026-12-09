# Channels

Requirement coverage: REQ-07 and REQ-08. IRC channels, direct messages,
sending and foreground catch-up are **not implemented yet**. The intended
shared protocol implementation is the Rust core exposed through UniFFI.

The prototype keeps message drafts separately for each conversation. Opening
a transcript at its latest message, or returning to the bottom, marks that
conversation read through the Channels service.
