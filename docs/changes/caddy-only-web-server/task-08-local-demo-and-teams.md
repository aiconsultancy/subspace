---
from: delivery.md
status: completed
created: "2026-12-04"
approval:
  by: Jack (delegated to the agent, "make the best choices")
  date: "2026-12-04"
depends-on: ["task-07-overlay-sites-and-fleet-gateway.md"]
work-items: []
---

# Task 08: The local demo's API on the one Caddy, and Teams guidance

## Objective and coverage

A local demo VM runs one Caddy: the demo API's name becomes a site of `subspace-fleet-web`. `docs/teams.md` names only `cloudflared`. Covers REQ-01 (A1b) and the Teams sentence in REQ-01.

## Scope and prerequisites

`vm/fleet_setup.py` (`LOCAL_DEMO_SITE`, certificate, overlay account, isolation, old unit), `lib/web.py` and `lib/runtime.py` (`api` upstream), `vm/local-demo-network.sh`, root `install.sh` (certificate path), `docs/teams.md`, installer README.

## Work

- [x] `api` upstream: the local Subspace API on port 3000; `/api/v1/auth/dev` and below always 404; the API sees the client's `Host`, as the demo's Caddy passed it.
- [x] `subspace-setup` adds the `local-demo-api` site (keeping any other sites), generates its certificate in the secrets directory's `sites/`, creates `subspace-local-network` before the installer, and admits `ss-fleet-web` to port 3000 once it exists, for the demo or a hand-written `api` site.
- [x] Retire the old `subspace-local-gateway.service` (now through `web.migrate()` and the installer's retired units, task-09); stop creating `subspace-local-gateway`.
- [x] `local-demo-network.sh`: no Caddy, no gateway unit or Caddyfile; checks the site's certificate and `subspace-fleet-web`; health check through the new certificate; `install.sh` fetches it for the Desktop profile.
- [x] `docs/teams.md`: `cloudflared` only; a fleet Caddy site is not supported for the public path.

## Acceptance and verification

`setup_test.py`, `web_test.py` render and live tests, shellcheck and `bash -n` on the demo script.

## Evidence

Independently rerun by the coordinating agent on 4 December 2026 in `ubuntu:24.04` with the pinned Caddy 2.11.9 (checksum verified), with `git` and `jq` installed: policy, headscale, private_network, setup, memory, medical, toolchains, officer_code_gateway, agentsview, web, crew_mapping and fleet_checkout pass; sessions fails only `test_the_default_modes_render_byte_for_byte_as_before`, identically on origin/main 7a4889657. shellcheck clean.

- `setup_test.py` `test_the_local_demo_api_is_a_site_of_the_fleets_web_server`: `fleet_config` adds `LOCAL_DEMO_SITE` and replaces an older one of that name while keeping other sites; without `localDemo` the sites are left as they were; the site validates as `127.0.0.1:18444` to `api`; isolation gives `3000:ss-fleet-web` (beside `3000:ss-fleet-gateway`) only once the account exists, and for a non-demo fleet only when a site names `api`.
- `web_test.py` `test_an_api_site_never_serves_development_sign_in` and the live run with the pinned Caddy: `POST /api/v1/auth/dev/token` and `GET /api/v1/auth/dev` get 404 without reaching the API; `/health` reaches it with the client's `Host`.
- Not run: the local demo itself (`./install.sh --local-demo` needs a Lima VM and downloads Headscale and Tailscale), so A1b is covered by these offline checks only.
- Offline suite rerun in `ubuntu:24.04` (Python 3.12.3) with the pinned Caddy 2.11.9 linux_arm64: shellcheck over `subspace-installer/*.sh`, `tests/*.sh` and `vm/*.sh` clean; `bash -n` clean on `install.sh`, `subspace-installer/install.sh`, `vm/audit.sh`, `vm/local-demo-network.sh` and `tests/smoke-container.sh`; policy 142, headscale 7, private_network 35, setup 150, memory 33, medical 15, toolchains 55, officer_code_gateway 1, agentsview 8, web 13, crew_mapping 4, fleet_checkout 8 all OK; sessions 52 with only the golden failure that origin/main has too. `smoke.sh` rerun: every step up to the pre-existing `fixture.py local` stop passed, including the 13 web tests.
- Review fix (HIGH): a fresh demo's preflight dry run refused the not-yet-created `subspace-local-network`. `fleet_setup.installer` now passes `SUBSPACE_PLANNED_ACCOUNTS` (the demo site's overlay account, `planned_accounts`) to dry runs only; `runtime.py plan` hands it to `web.check_host`, which accepts only those accounts as missing; the real run (`prepare`) still requires them, and setup creates the account before it. The demo certificate is no longer created during a setup dry run: `planned_secrets` generates it in the dry run's scratch copy, and the real run creates it in `/root/fleet/fleet.secrets/sites/` before the preflight. `setup_test.py` `test_a_fresh_local_demo_dry_run_plans_its_overlay_account_and_certificate`: with no secrets directory and the account absent, the planned copy holds the certificate (key 0600) that passes `check_files`, nothing is created under `/root/fleet`, the dry-run installer call carries the planned account and the real call does not, and `check_host` accepts the absent planned account but refuses it unplanned.
- Development sign-in bypasses: the API's router was probed directly (Effect 4.1.4 `HttpRouter` on `BunHttpServer`, as `src/api.ts` serves it, with `POST /api/v1/auth/dev/token`). It ignores case, decodes escapes (`%64ev`, `%74oken`, `%61pi`), merges slashes, resolves `.`, `..`, `%2e`, ignores a trailing slash, ends a path at `;` (`token;x` routes), treats `\\` as `/`, and does not route `%2F` or `;` before `token`. The matcher is now the prefix `/api/v1/auth/dev*` (no other API route starts with it). The live pinned-Caddy test sends 42 spellings byte for byte: 39 get 404 at Caddy without reaching the API; three reach it as `/api/v1/auth;/dev/token`, `/api/v1;x/auth/dev/token` and `/api/v1%5Cauth%5Cdev%5Ctoken` (Caddy escapes the backslash), and the probed router answers 404 for each. No spelling reaches development sign-in.
- Rerun in `ubuntu:24.04` with the pinned Caddy 2.11.9 linux_arm64: shellcheck (installer `*.sh`, `tests/*.sh`, `vm/*.sh`) and `bash -n` clean; policy 142, headscale 7, private_network 35, setup 151, memory 33, medical 15, toolchains 55, officer_code_gateway 1, agentsview 8, web 13, crew_mapping 4, fleet_checkout 8 all OK; sessions 52 with only the golden failure origin/main shares. `smoke.sh` stops at the same pre-existing `fixture.py local` step after passing everything before it.
- Restructured after the code review (task-09) with identical rendering; Run in `ubuntu:24.04` (python3, git, jq, openssl, iproute2, shellcheck) with `CADDY` set to the pinned Caddy 2.11.9 linux_arm64, against this tree and against a full export of origin/main 7a4889657: shellcheck (installer `*.sh`, `tests/*.sh`, `vm/*.sh`) clean on both. This tree: policy 142, headscale 7, private_network 35, setup 151, memory 33, medical 15, toolchains 55, officer_code_gateway 1, agentsview 8, web 15, crew_mapping 4, fleet_checkout 8, subspace_token 12 OK; subspace_irc 17 OK on one run and one timing failure (`test_a_failure_after_the_message_is_written_says_it_may_have_been_posted`) on another, the same flake origin/main shows; sessions 52 with only the golden failure `test_the_default_modes_render_byte_for_byte_as_before`, which origin/main has too; deployment_repo 7 OK once the worktree's `.git` file (which points outside the container) is removed, as in origin/main's export. `github_app_test.py` is a helper the smoke test calls with arguments, not a standalone test, on both. `smoke.sh` passes every step up to the pre-existing `fixture.py local` stop, including the real install's site checks through openssl, `caddy validate` of the installed `caddy.json`, the 0.0.0.0 and held-port dry-run refusals and the 15 web tests.
