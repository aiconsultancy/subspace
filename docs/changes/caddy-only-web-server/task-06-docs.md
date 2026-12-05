---
from: delivery.md
status: completed
created: "2026-12-04"
approval:
  by: Jack (delegated to the agent, "make the best choices")
  date: "2026-12-04"
depends-on: ["task-03-single-caddy.md", "task-04-cliproxy-panel.md"]
work-items: []
---

# Task 06: docs

## Objective and coverage

Describe operator sites and remove nginx from the installer and fleet-VM docs. Covers REQ-08.

## Scope and prerequisites

`INSTALL.md`, `docs/private-access.md`, `docs/headscale.md`, `subspace-installer/README.md`, `vm/fleet_setup.py`, `vm/audit.sh`, tests.

## Work

- [x] Replace the nginx section and helpers with operator sites.
- [x] Document the `sites` schema and the `sites/` secrets directory entries.

## Acceptance and verification

`git grep -n -i nginx -- ':!docs/changes'` is empty (A17).

## Evidence

Independently rerun by the coordinating agent on 4 December 2026 in `ubuntu:24.04` with the pinned Caddy 2.11.9 (checksum verified), with `git` and `jq` installed: policy, headscale, private_network, setup, memory, medical, toolchains, officer_code_gateway, agentsview, web, crew_mapping and fleet_checkout pass; sessions fails only `test_the_default_modes_render_byte_for_byte_as_before`, identically on origin/main 7a4889657. shellcheck clean.

- `git grep -n -i nginx -- ':!docs/changes'` and `grep -rni nginx` over the untracked files: no matches (A17).
- `shellcheck subspace-installer/*.sh subspace-installer/tests/*.sh`: clean. `bash -n` on the changed scripts: clean.
- Approved-spec amendments: `docs/headscale.md` "Fleet service access" now documents overlay sites instead of `cmd/fleet-gateway`; `docs/teams.md` names only `cloudflared`; the README's operator-site table adds `overlayUser`, the `api` upstream and the local demo's site. `git grep -n -i nginx -- ':!docs/changes' ':!subspace-desktop/docs/changes'`: no matches.
