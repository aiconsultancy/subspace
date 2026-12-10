---
from: delivery.md
status: completed
created: "2026-12-04"
approval:
  by: Jack (delegated to the agent, "make the best choices")
  date: "2026-12-04"
depends-on: ["task-01-site-config.md", "task-02-site-files-and-host-checks.md"]
work-items: []
---

# Task 03: single caddy

## Objective and coverage

Render one Caddy unit and one Caddyfile for previews, officer code and sites, with access rules and the read gateway. Covers REQ-01, REQ-02, REQ-04, REQ-05.

## Scope and prerequisites

`lib/web.py`, `lib/mockups.py`, `lib/officer_code.py`, `lib/runtime.py` render.

## Work

- [x] `web.caddyfile()` with the global block and all site blocks.
- [x] `render_web()` writes the Caddyfile, TLS copies and `web-listeners`, and the `web` unit; the `preview` and `officer-code` units retire.
- [x] Preview store readable by `ss-fleet-web` through the group.
- [x] Read gateway as described in delivery.md.

## Acceptance and verification

Render tests in `tests/sessions_test.py`; live Caddy checks in `tests/web_test.py` (A1, A2, A3, A7–A14).

## Evidence

Independently rerun by the coordinating agent on 4 December 2026 in `ubuntu:24.04` with the pinned Caddy 2.11.9 (checksum verified), with `git` and `jq` installed: policy, headscale, private_network, setup, memory, medical, toolchains, officer_code_gateway, agentsview, web, crew_mapping and fleet_checkout pass; sessions fails only `test_the_default_modes_render_byte_for_byte_as_before`, identically on origin/main 7a4889657. shellcheck clean.

- `sessions_test.py` `test_one_web_server_serves_previews_officer_code_and_sites` passes: one `subspace-fleet-web.service`, one Caddyfile with the preview, OfficerCode and both site blocks, `web-listeners`, TLS copies, the replaced token only, a removed site gone, and the unit retired when nothing needs it. `test_default_mockups_and_impeccable_are_wired_and_retire_independently` passes with the publisher's `UMask=0027`.
- `web_test.py` `LiveSiteTests` ran the pinned Caddy with five sites on one listener: allowed source 200 with `Host: 127.0.0.1:<port>`; other source 403 with no upstream request; other path 404; unknown SNI and a TLS 1.1-only client refused in the handshake; previews served from files, POST 403, `/` 404; read gateway GET reached the upstream with the stored bearer and no `Cookie` or `X-API-Key`, POST 403 without reaching it. `RenderTests.test_the_whole_configuration_adapts`: `caddy adapt` succeeds, no `h3`, no ACME.
- `officer_code_gateway_test.py` passes over TLS through the shared global block.
- Manual check with the pinned Caddy 2.11.9 (macOS build, checksum matched the release's checksums file): `curl --tlsv1.1 --tls-max 1.1` exited 35 and an unknown SNI got a TLS alert.
- smoke.sh: `caddy validate` of the installed `/etc/subspace-fleet/web/Caddyfile` passed; the Caddyfile is `root ss-fleet-web 640`; `/etc/subspace-fleet/units` has one `subspace-fleet-web` unit and no `preview` or `officer-code` unit.
- Offline tests ran in an `ubuntu:24.04` container (Python 3.12.3) with `CADDY` set to the pinned Caddy 2.11.9 linux_arm64 binary (release SHA-256 matched `lib/releases.tsv`). `sessions_test.py` has one failure, `test_the_default_modes_render_byte_for_byte_as_before` (golden `stargate-gateway-agent-vireo.json`), which fails identically on origin/main 7a4889657.
- Review fix: the earlier unknown-SNI assertion used a verifying client. With verification off, a name that no site declares but that the loaded wildcard certificate covers (`other.fleet.example.com` against `*.fleet.example.com`) **completed the handshake**: Caddy's Caddyfile adapter always appends a catch-all `{}` TLS connection policy. The render now adapts the Caddyfile with the pinned Caddy (`web.adapt`), drops policies without an SNI match, writes `/etc/subspace-fleet/web/caddy.json` and the unit runs `caddy run --config caddy.json`. Live test (non-verifying client): the declared name connects; `unknown.example.com` and the covered-but-undeclared `other.fleet.example.com` both fail with a server TLS alert (internal error). `RenderTests` asserts every adapted policy names its SNI, and that a broken Caddyfile is refused.
- Rerun in ubuntu:24.04 with the pinned Caddy: shellcheck clean; policy 142, headscale 7, private_network 35, setup 149, memory 33, medical 15, toolchains 55, officer_code_gateway 1, agentsview 8, web 11, crew_mapping 4, fleet_checkout 8 all OK; sessions 52 with only the pre-existing golden failure.
- smoke.sh rerun: `caddy validate --config /etc/subspace-fleet/web/caddy.json` and the unit's `ExecStart` check passed; it stops at the same pre-existing `fixture.py local` step as origin/main.
- Restructured after the code review (task-09) with identical rendering; Run in `ubuntu:24.04` (python3, git, jq, openssl, iproute2, shellcheck) with `CADDY` set to the pinned Caddy 2.11.9 linux_arm64, against this tree and against a full export of origin/main 7a4889657: shellcheck (installer `*.sh`, `tests/*.sh`, `vm/*.sh`) clean on both. This tree: policy 142, headscale 7, private_network 35, setup 151, memory 33, medical 15, toolchains 55, officer_code_gateway 1, agentsview 8, web 15, crew_mapping 4, fleet_checkout 8, subspace_token 12 OK; subspace_irc 17 OK on one run and one timing failure (`test_a_failure_after_the_message_is_written_says_it_may_have_been_posted`) on another, the same flake origin/main shows; sessions 52 with only the golden failure `test_the_default_modes_render_byte_for_byte_as_before`, which origin/main has too; deployment_repo 7 OK once the worktree's `.git` file (which points outside the container) is removed, as in origin/main's export. `github_app_test.py` is a helper the smoke test calls with arguments, not a standalone test, on both. `smoke.sh` passes every step up to the pre-existing `fixture.py local` stop, including the real install's site checks through openssl, `caddy validate` of the installed `caddy.json`, the 0.0.0.0 and held-port dry-run refusals and the 15 web tests.
