---
from: delivery.md
status: completed
created: "2026-12-04"
approval:
  by: Jack (delegated to the agent, "make the best choices")
  date: "2026-12-04"
depends-on: ["task-01-site-config.md", "task-03-single-caddy.md", "task-05-firewall-audit.md"]
work-items: []
---

# Task 07: Overlay sites and removal of cmd/fleet-gateway

## Objective and coverage

Serve what the Desktop network helper's Go `cmd/fleet-gateway` served as loopback operator sites published by an overlay node's TCP forwarding, and remove the Go gateway. Covers REQ-01 (A1c) and amended REQ-02 and REQ-03 (loopback only for such sites).

## Scope and prerequisites

`lib/web.py` (`overlayUser`, loopback address rule, account check in the host check), `lib/runtime.py` and `lib/network.py` (firewall), `docs/headscale.md` "Fleet service access", `subspace-desktop/products/subspace/network-helper/cmd/fleet-gateway/`.

References found with `git grep -n -i 'fleet-gateway\|fleet_gateway'`, excluding Stargate's `subspace-fleet-gateway.service` and `ss-fleet-gateway`: `cmd/fleet-gateway/main.go`, `main_test.go` and `docs/headscale.md`. There is no build target, packaging step, CI job, release script or desktop code path for it: `scripts/build-network-helper.sh` builds the module root (`go build .`) and tests `./...`; `spaces/irc/src/tests/initiatives/activity/load/leave.rs`'s `fleet_gateway` is an unrelated test helper, and `subspace-desktop/docs/changes/private-fleet-access/` is change history, both left alone.

## Work

- [x] `overlayUser`: a loopback address only with it, never without; not root or a fleet `ss-` account; the account must exist (dry run).
- [x] Firewall: each overlay port admits only root, the operators and the overlay account; ports shared by several sites get one rule.
- [x] Remove `cmd/fleet-gateway` (main.go, main_test.go).
- [x] Replace the documented gateway configuration with two overlay sites (Stargate under `/api/v1/`, AgentsView), `allow` and `readGateway.sources` `127.0.0.1/32`, credential per service.

## Acceptance and verification

`web_test.py` ConfigTests and HostTests, `policy_test.py` firewall test, the network helper's Go tests, vet and build, and `git grep -n cmd/fleet-gateway`.

## Evidence

Independently rerun by the coordinating agent on 4 December 2026 in `ubuntu:24.04` with the pinned Caddy 2.11.9 (checksum verified), with `git` and `jq` installed: policy, headscale, private_network, setup, memory, medical, toolchains, officer_code_gateway, agentsview, web, crew_mapping and fleet_checkout pass; sessions fails only `test_the_default_modes_render_byte_for_byte_as_before`, identically on origin/main 7a4889657. shellcheck clean.

- `web_test.py`: an overlay site on `127.0.0.1:18444` with `overlayUser` and a read gateway is accepted; refusals for loopback without `overlayUser` (`127.0.0.1 is loopback: only a site with overlayUser`), `overlayUser` with a private address, `overlayUser` `ss-ouzel` or `root`, and a missing account (`overlayUser subspace-missing-router is not a Linux account`).
- `policy_test.py` `SiteTests.test_the_web_server_reaches_only_the_services_its_sites_name`: two overlay sites on 18444 render one `dport 18444 meta skuid != { 0, 706 }` rule, and 18444 appears once in the input chain's listener set.
- `bash subspace-desktop/scripts/build-network-helper.sh --test` (Go 1.27.4 through mise, `-tags=ts_omit_webclient`): `ok github.com/aiconsultancy/subspace/embedded-network`. `go vet -mod=readonly -tags=ts_omit_webclient ./...`: no findings. `build-network-helper.sh aarch64-apple-darwin <tmp>`: built a 20 MB helper.
- `git grep -n cmd/fleet-gateway -- ':!docs/changes' ':!*/docs/changes'`: no matches (A1c). `git grep -n -i fleet-gateway` outside Stargate's unit and account names and change history: no matches.
- Offline suite rerun in `ubuntu:24.04` (Python 3.12.3) with the pinned Caddy 2.11.9 linux_arm64: shellcheck over `subspace-installer/*.sh`, `tests/*.sh` and `vm/*.sh` clean; `bash -n` clean on `install.sh`, `subspace-installer/install.sh`, `vm/audit.sh`, `vm/local-demo-network.sh` and `tests/smoke-container.sh`; policy 142, headscale 7, private_network 35, setup 150, memory 33, medical 15, toolchains 55, officer_code_gateway 1, agentsview 8, web 13, crew_mapping 4, fleet_checkout 8 all OK; sessions 52 with only the golden failure that origin/main has too. `smoke.sh` rerun: every step up to the pre-existing `fixture.py local` stop passed, including the 13 web tests.
- Review fix (HIGH): firewall grants for loopback sites were keyed by port only. `network.rules` now takes `loopback_sites`, keyed by (address, port): each listener gets `oifname "lo" ip|ip6 daddr <address> tcp dport <port> meta skuid != {root, operators, its overlay account}` and `iifname != "lo" … daddr <address> tcp dport <port>` reject, and loopback ports no longer join the port-only inbound set. `web.config` refuses two sites on one exact listener with different `overlayUser`s. `policy_test.py`: sites on `127.0.0.1:18444` (two, one account), `127.0.0.2:18444` and `[::1]:18444` (another account) and a private site on `10.20.0.6:18444` render exactly three address-scoped output rules and three inbound rules, and 18444 is absent from the port-only inbound set, so the private site stays reachable. `web_test.py`: the conflicting-account refusal, and three sites sharing the port number on different addresses accepted.
- Rerun in `ubuntu:24.04` with the pinned Caddy 2.11.9 linux_arm64: shellcheck (installer `*.sh`, `tests/*.sh`, `vm/*.sh`) and `bash -n` clean; policy 142, headscale 7, private_network 35, setup 151, memory 33, medical 15, toolchains 55, officer_code_gateway 1, agentsview 8, web 13, crew_mapping 4, fleet_checkout 8 all OK; sessions 52 with only the golden failure origin/main shares. `smoke.sh` stops at the same pre-existing `fixture.py local` step after passing everything before it.
- Restructured after the code review (task-09) with identical rendering; Run in `ubuntu:24.04` (python3, git, jq, openssl, iproute2, shellcheck) with `CADDY` set to the pinned Caddy 2.11.9 linux_arm64, against this tree and against a full export of origin/main 7a4889657: shellcheck (installer `*.sh`, `tests/*.sh`, `vm/*.sh`) clean on both. This tree: policy 142, headscale 7, private_network 35, setup 151, memory 33, medical 15, toolchains 55, officer_code_gateway 1, agentsview 8, web 15, crew_mapping 4, fleet_checkout 8, subspace_token 12 OK; subspace_irc 17 OK on one run and one timing failure (`test_a_failure_after_the_message_is_written_says_it_may_have_been_posted`) on another, the same flake origin/main shows; sessions 52 with only the golden failure `test_the_default_modes_render_byte_for_byte_as_before`, which origin/main has too; deployment_repo 7 OK once the worktree's `.git` file (which points outside the container) is removed, as in origin/main's export. `github_app_test.py` is a helper the smoke test calls with arguments, not a standalone test, on both. `smoke.sh` passes every step up to the pre-existing `fixture.py local` stop, including the real install's site checks through openssl, `caddy validate` of the installed `caddy.json`, the 0.0.0.0 and held-port dry-run refusals and the 15 web tests.
