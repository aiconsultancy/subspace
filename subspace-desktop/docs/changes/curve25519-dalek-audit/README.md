# Curve25519 dependency audit

Update the copy of `curve25519-dalek` used by the Framework and Desktop
Entra sign-in dependency chain from 5.0.0 to 5.1.0 to address
[`RUSTSEC-2026-0620`](https://rustsec.org/advisories/RUSTSEC-2026-0620).

- [x] Update both workspace lockfiles and preserve unrelated resolutions.
- [x] Verify the lockfiles and audit Framework, Desktop and both excluded
  terminal workspaces. Check that the default Desktop product graph omits 4.1.3
  and that enabling `tsx-spaces` brings it in through `ed25519-dalek` 2.2.0.
- [x] Run a locked compile check of `subspace-entra-auth` on stable Rust 1.99.0.
- [ ] By 2026-12-17, review the exception in
  [`deny.toml`](../../../deny.toml). Remove it when the experimental TSX
  dependency chain can use a fixed release. No compatible 4.x fix is
  available, and stable Rust 1.99.0 does not compile the affected backend
  in 4.1.3.
