# Channels

Own channel and direct-message presentation state, message history, sending,
replies, unread indicators and IRC session coordination. Implement REQ-07 and
REQ-08, using the shared Rust IRC core through its planned UniFFI interface.

Do not implement a second IRC protocol stack or persist credentials in logs.
Do not keep a background socket alive: iOS suspension can terminate it and
credentials must remain protected.

On foreground or network change, reconnect as needed and catch up with
`draft/chathistory`. Merge history without duplicates and preserve message
order; retain recent local history so a channel can render before reconnect.
Test ordering, deduplication and catch-up logic in the Unit tier using fakes.
