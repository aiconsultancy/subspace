---
from: delivery.md
status: completed
created: "2026-12-04"
approval:
  by: Jack (delegated to the agent, "make the best choices")
  date: "2026-12-04"
depends-on: ["task-01-site-config.md"]
work-items: []
---

# Task 02: site files and host checks

## Objective and coverage

Read site certificates, keys and read-gateway tokens from the secrets directory, check them and the host, and stage them. Covers REQ-02 (rerun keeps files) and REQ-03.

## Scope and prerequisites

`lib/web.py`, `lib/runtime.py` main (prepare and plan), `install.sh`.

## Work

- [x] Read files from `<secrets-dir>/sites/` with `private_file`, falling back to `/etc/subspace-fleet/sites/`.
- [x] Check certificate expiry, host coverage and key pairing; token format.
- [x] Check the VM owns each address and that no non-fleet process listens on the port, naming it.
- [x] Stage the full set; `install.sh` makes `/etc/subspace-fleet/sites/` exactly that set.

## Acceptance and verification

Tests for missing, expired, uncovered, mismatched and occupied cases (A5, A6).

## Evidence

Independently rerun by the coordinating agent on 4 December 2026 in `ubuntu:24.04` with the pinned Caddy 2.11.9 (checksum verified), with `git` and `jq` installed: policy, headscale, private_network, setup, memory, medical, toolchains, officer_code_gateway, agentsview, web, crew_mapping and fleet_checkout pass; sessions fails only `test_the_default_modes_render_byte_for_byte_as_before`, identically on origin/main 7a4889657. shellcheck clean.

- `web_test.py` FileTests and HostTests pass: files from `sites/` or the installed copies; missing, group-readable, expired, uncovered-host, mismatched-key, non-PEM and bad-token refusals; unowned address; a port held by another process is refused naming it (`httpd already listens on 10.20.0.6:443`), wildcard holders too, and a fleet account's listener is not a conflict.
- `subspace-installer/tests/smoke.sh` (Docker, ubuntu:24.04): the first install with a site on the container's own address passed prepare's file and host checks and installed `/etc/subspace-fleet/sites/fleet.key` as `root 600`; a dry run with `"address": "0.0.0.0"` exited non-zero with `Site sessions listens on 0.0.0.0, every address`; a dry run while `python3 -m http.server` held `<address>:443` exited non-zero with `Site sessions: python3 already listens on <address>:443` (A4, A6).
- Offline tests ran in an `ubuntu:24.04` container (Python 3.12.3) with `CADDY` set to the pinned Caddy 2.11.9 linux_arm64 binary (release SHA-256 matched `lib/releases.tsv`). `sessions_test.py` has one failure, `test_the_default_modes_render_byte_for_byte_as_before` (golden `stargate-gateway-agent-vireo.json`), which fails identically on origin/main 7a4889657.
- Review fix: the port check no longer exempts every `ss-*` account, only Caddy (or, without root, an unnamed process) running as `ss-fleet-web` or the retired `ss-fleet-preview`/`ss-fleet-officer-code` servers. Refusals now name the account too. `web_test.py` HostTests: `python3` as `ss-ouzel` on the site's port → `python3 (ss-ouzel) already listens on 10.20.0.6:443`; the same without a process name → `another process (ss-ouzel)`; a non-Caddy process as `ss-fleet-web` → refused; Caddy as `ss-fleet-web` or `ss-fleet-officer-code`, and an unnamed `ss-fleet-web` listener → accepted. Rerun in ubuntu:24.04: web 11 tests OK.
