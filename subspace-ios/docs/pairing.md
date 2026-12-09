# Pairing

Requirement coverage: REQ-04, REQ-09 and REQ-12. Pairing is **not implemented
yet**. The device-key bridge creates a P-256 key in the Secure Enclave (in the
Keychain on the simulator), and passes only the public key and signatures to
Rust. Task 09 owns the unique Keychain tag, pending identity and its lifecycle.
Signing is synchronous and runs on the core's blocking pool. Cancelling a call
through the Swift cancellation adapter returns without waiting for a signature
already in progress; generated UniFFI calls must not be used directly by app
code because their async glue does not observe Swift cancellation.
At most four blocking operations run at once; a cancelled operation that has
not started is skipped. Security framework calls already in flight have no
enforced deadline. Route values are not exposed through the FFI yet.
Keep invite and key material out of logs, preferences and crash diagnostics.
