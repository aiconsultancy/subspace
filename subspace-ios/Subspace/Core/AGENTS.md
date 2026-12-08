# Core primitives

Own small shared value types, formatting helpers, dependency protocols and
logging utilities used across feature areas. Support REQ-12 by ensuring logs
and diagnostics cannot expose credentials or pairing material.

Do not put feature workflows, screens, transport clients or a new global
business singleton here. Keep shared domain functionality in
`subspace-mobile-core`, exposed through UniFFI, rather than duplicating its
logic in Swift.

Treat URLs and server responses as untrusted input. Redact sensitive values
before logging, including nested errors. Cover reusable behaviour and redaction
with the Unit test tier; avoid tests that require a live deployment.
