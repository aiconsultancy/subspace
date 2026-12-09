# Pairing

Requirement coverage: REQ-04, REQ-09 and REQ-12. Pairing is **not implemented
yet**. The device-key bridge creates a P-256 key in the Secure Enclave (in the
Keychain on the simulator), and passes only the public key and signatures to
Rust. Task 09 owns the unique Keychain tag, pending identity and its lifecycle.
Signing and certificate creation are synchronous and must run off the UI thread.
Keep invite and key material out of logs, preferences and crash diagnostics.
