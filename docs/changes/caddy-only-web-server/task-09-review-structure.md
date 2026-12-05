---
from: delivery.md
status: completed
created: "2026-12-05"
approval:
  by: Jack (delegated to the agent, "make the best choices")
  date: "2026-12-05"
depends-on: ["task-03-single-caddy.md", "task-07-overlay-sites-and-fleet-gateway.md", "task-08-local-demo-and-teams.md"]
work-items: []
---

# Task 09: Structure after the code quality review

## Objective and coverage

Fix the thermo-nuclear review's blocking findings (F1 to F3) and advisories (F5 to F11) on PR #190 without changing behaviour (REQ-01 to REQ-08 unchanged). F4, rendering Caddy JSON directly, is a recorded follow-up.

## Scope and prerequisites

`lib/web.py`, `lib/runtime.py`, `lib/network.py`, `lib/officer_code.py`, `vm/fleet_setup.py`, `vm/local-demo-network.sh`, `install.sh`, tests.

## Work

- [x] F1: rendering moves to `web.render()` returning a `Plan` (no I/O beyond `caddy adapt` on standard input); `runtime.render_web()` writes it and the unit. `share_previews`, `management_site` and the old-file cleanup move to `web.py` (`migrate()`, `management()`). Render reads the installed site files once and parses tokens once (`web.tokens()`); one predicate, `web.enabled()`, decides whether there is anything to serve.
- [x] F2: `web.UPSTREAMS` maps each upstream to its fleet service key; `web.config()` resolves each site's `target` once; `site_block()` and `render_firewall()` read it; the render-time port dict and the firewall's own map are gone. The Subspace API's port stays with the lockdown's isolation (a reject there is final before the fleet table), so `subspace-setup` reads `/etc/subspace-fleet/web-services`, which the render writes from the checked sites, instead of parsing fleet.json; its account-existence skip is gone.
- [x] F3: `SUBSPACE_PLANNED_ACCOUNTS`, `planned_accounts()` and `check_host`'s `planned` parameter are removed; setup creates `subspace-local-network` with the demo certificate before its preflight; `local-demo-network.sh` no longer creates it; the only overlay-account check is `web.check_host()`.
- [x] F5: `web.config()` split into `listener()`, `hostnames()`, `upstream()`, `restrictions()`, `read_gateway()`; `site_block(site, Context)`.
- [x] F6: certificates checked with `openssl x509 -noout -startdate -enddate -ext subjectAltName` and key pairing by comparing `openssl x509 -pubkey` with `openssl pkey -pubout -passin pass:`, all on standard input; no temporary files. `install.sh` installs openssl before prepare when missing.
- [x] F7: `web.enabled(cfg)`, `management_key_wanted(cfg)`.
- [x] F8: `network.rules(..., clients={}, loopback_sites={})`.
- [x] F9: `render()` creates the web account before the previews, which only take its group.
- [x] F10: upgrade-only code in `web.migrate()` with `REPLACED_ACCOUNTS`, `REPLACED_FILES`, `REPLACED_UNITS`; the local demo's old gateway unit goes through the installer's retired units; the custom proxy-mode errors are gone, and the generic refusals name the unknown fields and point to `sites`.
- [x] F11: `supplied()` replaces the nested conditional context managers.
- [x] F4 recorded as a follow-up in delivery.md.

## Acceptance and verification

Rendered site blocks identical before and after for every site kind; offline suites against origin/main; smoke test.

## Evidence

- Rendering equivalence: the site blocks for a read-gateway Stargate site, a two-host CLIProxyAPI panel on 8443, a previews site, an overlay `api` site and a raw-port site, rendered with f5fb8895c's `web.py` and with this one from the same fleet.json entries, are byte-identical, and `config()` returns the same sites apart from the new `target`.
- New and changed tests: `web_test.py` `PlanTests` (every planned file, listener, privileged flag, `services`, `enabled`, `management`), `MigrationTests` (replaced files removed, earlier previews converged to the group, the old demo unit named only while installed); the live test now runs `web.render()`'s plan through the pinned Caddy; `sessions_test.py` checks `web-services` and that an upgraded demo's gateway unit is retired; `setup_test.py` checks the `web-services`-driven isolation and that a fresh demo's dry run plans the certificate and reports the missing account while the real run creates it; `policy_test.py` checks the generic refusals point to `sites`.
- Line counts (f5fb8895c → now): `lib/runtime.py` 5121 → 5066, `vm/fleet_setup.py` 4828 → 4810, `lib/web.py` 578 → 731.
- Run in `ubuntu:24.04` (python3, git, jq, openssl, iproute2, shellcheck) with `CADDY` set to the pinned Caddy 2.11.9 linux_arm64, against this tree and against a full export of origin/main 7a4889657: shellcheck (installer `*.sh`, `tests/*.sh`, `vm/*.sh`) clean on both. This tree: policy 142, headscale 7, private_network 35, setup 151, memory 33, medical 15, toolchains 55, officer_code_gateway 1, agentsview 8, web 15, crew_mapping 4, fleet_checkout 8, subspace_token 12 OK; subspace_irc 17 OK on one run and one timing failure (`test_a_failure_after_the_message_is_written_says_it_may_have_been_posted`) on another, the same flake origin/main shows; sessions 52 with only the golden failure `test_the_default_modes_render_byte_for_byte_as_before`, which origin/main has too; deployment_repo 7 OK once the worktree's `.git` file (which points outside the container) is removed, as in origin/main's export. `github_app_test.py` is a helper the smoke test calls with arguments, not a standalone test, on both. `smoke.sh` passes every step up to the pre-existing `fixture.py local` stop, including the real install's site checks through openssl, `caddy validate` of the installed `caddy.json`, the 0.0.0.0 and held-port dry-run refusals and the 15 web tests.
