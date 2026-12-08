# Pairing

Own parsing and validation of pairing links, redemption coordination, device
identity setup and the transition into a paired session. This area implements
REQ-04 and the local identity lifecycle required by REQ-09 and REQ-12.

Do not store invite material in general preferences or move private keys out
of Keychain/Secure Enclave protection. Never log the invite, pre-auth key,
device token or full pairing URL. Discard single-use link secrets after use.

The simulator has no Secure Enclave: use the specified Keychain fallback
there, while preferring Secure Enclave on supported hardware. Confirm before
replacing an existing identity; revocation must clear identity and cached
private data. Test parsing, secret handling and lifecycle with Unit tests.
