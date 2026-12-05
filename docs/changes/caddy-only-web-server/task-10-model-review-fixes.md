---
from: delivery.md
status: completed
created: "2026-12-05"
approval:
  by: Jack (delegated to the agent, "make the best choices")
  date: "2026-12-05"
depends-on: ["task-09-review-structure.md"]
work-items: []
---

# Task 10: Fixes from the model reviews of PR #190

## Objective and coverage

Verify each finding of the Claude Opus 5.5 and GPT-6.2 Sol reviews against 1329458b6 and the pinned upstream sources, then fix or refute it. Behaviour is otherwise unchanged (REQ-01 to REQ-08).

## Scope and prerequisites

`lib/web.py`, `lib/runtime.py`, `lib/mockups.py`, `vm/fleet_setup.py`, `vm/audit.sh`, `install.sh`, tests, README, `docs/headscale.md`. CLIProxyAPI v8.0.78 source (tag clone) and Stargate's preview scripts for verification.

## Work

- [x] 1 (P1) Panel asset path: verified (`internal/managementasset/updater.go` `StaticDir`: `MANAGEMENT_STATIC_PATH`, then the writable path, else `dirname(config)/static` = `/etc/subspace-fleet/static`, read-only under `ProtectSystem=strict`; the auto-updater `MkdirAll`s it on start). Fixed: the proxy unit sets `MANAGEMENT_STATIC_PATH` to its home's `static` when a management site exists.
- [x] 2 (P1) Plaintext key returned via the panel: verified (`config_v8.go` `ConfigV8` and `config_basic.go` `GetConfigYAML` return proxy.json as read, `management.secret-key` included; `config_load.go` hashes in memory and its write-back fails silently on a read-only file). Fixed: with a management site proxy.json holds only the bcrypt hash (`looksLikeBcrypt` accepts `$2a$`; `hashSecret` uses cost 10, as `caddy hash-password --bcrypt-cost 10` does); Caddy answers 403 for `/v0|v8/management/config.yaml`; the plaintext stays only in the root:ss-fleet-web key file and the quota watcher's file.
- [x] 3 (P1) Refused site takes down private ingress: verified (`ingress.quiesce` ran before `preflight`). Fixed: the preflight runs first whenever there is ingress or a local API. Answers and secrets saved earlier in setup are unchanged, as for any other refusal.
- [x] 4 (P1) Raw upstream reaching the API: verified (`occupied` held the API's ports only with `memory.localApi`, and a loopback `api.url` only with previews or OfficerCode). Fixed: `web.config(..., protected=)` refuses a raw upstream on any fleet service's port, on or off (API, agent listener, PostgreSQL, dashboard, AgentsView and its reader, CLIProxyAPI, previews, Stargate's Fleet API, loopback `api.url`/`agentUrl`/`agentMcpUrl`, installed engine ports), and raw targets join the listeners engines avoid.
- [x] 5 (P2) Port 80: fixed by refusing it in `listener()`. Adapting the whole config in prepare is left: the pinned Caddy is installed after prepare (recorded in delivery.md).
- [x] 6 (P2) Panel include: verified (path and loopback source were guessable from a loopback overlay site). Fixed: the include path is `/subspace-management/panel-<HMAC-SHA256(management key)>`, named only in Caddy's configuration; it must still come before the source check because Caddy's internal request has no allowed source.
- [x] 7 (P2) Lockdown API exception on standalone upgrades: explained, not changed. The isolation table is `subspace-setup`'s (lockdown.sh); `install.sh` does not manage it, and a VM without it has no exception to change. README (Operator sites, Upgrade notes) says to run `subspace-setup` after adding or removing an `api` site.
- [x] 8 (P2) Token literals: fixed. Caddy 2.11.9's `{file.*}` placeholder (checked live: read per request, trailing newline trimmed) reads `/etc/subspace-fleet/web/tokens/<credential>` and `keys/management-key` (root:ss-fleet-web 0640); neither the Caddyfile nor caddy.json holds them.
- [x] 9 (P2) Preview migration race: fixed (`web.share()` per entry; a vanished entry is skipped). New previews already get the group from the publisher's `UMask=0027` and the setgid store.
- [x] 10 (P2/P3) Audit skipped loopback site listeners: fixed; recorded Caddy listeners are checked before the loopback exemption and a loopback one is reported as PASS.
- [x] 11 (P3) Uninstall and the retired demo gateway: fixed; `install.sh` uninstall accepts `subspace-local-gateway.service` (web.REPLACED_UNITS).
- [x] 12 (P3) Non-ASCII PEM: fixed; `check_files` refuses it.
- [x] 13 (P3) Old demo TLS files: fixed; `migrate()` removes `/etc/subspace-local-network/{Caddyfile,api.crt,api.key}` and leaves the Headscale files.
- [x] 14 (advisory) `web.LISTENERS_FILE`, `web.SERVICES_FILE` (audit.sh's comment points at them) and `mockups.STORE`.
- [x] Reviewer note, symlinks: Stargate's publisher refuses staged symlinks and hard links (`preview-bundle.ts` walk: `lstat`, `O_NOFOLLOW`, `nlink !== 1`) and writes regular files; its only symlinks are its own pointers into `bundles/` (`preview-store.ts`). Caddy's file_server has no setting to refuse symlinks; recorded as a risk.
- [x] Reviewer note, WebSockets: Stargate has no WebSocket server (`Bun.serve` without `upgrade`); AgentsView's routes were not checked, so a read-gateway source now gets 403 for any request with `Upgrade`.

## Acceptance and verification

The tests below, the live pinned-Caddy run, the smoke test, and a container uninstall.

## Evidence

- `web_test.py` (17, pinned Caddy, live): tokens and the management key absent from the Caddyfile and caddy.json; a replaced token file sent on the next request; `config.yaml` 403 through the site for a paired panel and a key holder (`/V8/management//config.yaml` too) with nothing reaching CLIProxyAPI; a request with `Caddy-Templates-Include` at the old include path reaches CLIProxyAPI as an ordinary path, not the panel; a read-gateway `Upgrade` request 403 without reaching the upstream; port 80 and a protected raw port refused; non-ASCII PEM refused; migration removes the demo's Caddyfile and API certificate but not `headscale.yaml`, and skips a removed preview.
- `policy_test.py` (143): proxy.json holds `$2a$10$…` and never the plaintext with a management site, plaintext without one; the unit's `env` is `MANAGEMENT_STATIC_PATH=/fixture/static`; `management_hash` with the pinned Caddy gives `^\$2a\$10\$` and is reused while the key is the same; `validate` refuses raw upstreams 3000, 3001, 5432, 8070, 8080, 8086, 8090, 8317, 8484 with those services off, and a loopback `api.url`/`agentUrl` port; a raw 9000 joins the listeners.
- `setup_test.py` `test_a_refused_preflight_leaves_private_ingress_running`: a refused preflight leaves `ingress.quiesce`, the API and the lockdown untouched; the same test fails on 1329458b6's `fleet_setup.py` ("Expected 'quiesce' to not have been called. Called 1 times.").
- `private_network_test.py`: `PASS  The web server listens for an overlay site on loopback address 127.0.0.1:18444.`
- `smoke.sh`: the fixture gains a `cpa` management site; the proxy unit's `MANAGEMENT_STATIC_PATH` is `$state/proxy/static`, CLIProxyAPI v8.0.78 started with it creates that directory, proxy.json holds a `$2a$10$` hash and not the key, and the plaintext key (what Caddy and the quota watcher send) gets 200 from `/v0/management/debug`; the token is in `web/tokens/sessions-token` and in neither the Caddyfile nor caddy.json; `keys/management-key` is `root ss-fleet-web 640`.
- Container uninstall: with `subspace-local-gateway.service` in `retired-units`, `install.sh uninstall --no-systemd` exits 0 and removes both unit files (1329458b6's name check would have died on it).
- Line counts (1329458b6 → now): `lib/runtime.py` 5066 → 5110, `vm/fleet_setup.py` 4810 → 4813, `lib/web.py` 731 → 778.
- Run in `ubuntu:24.04` (python3, git, jq, openssl, iproute2, shellcheck) with `CADDY` set to the pinned Caddy 2.11.9 linux_arm64, against this tree and a full export of origin/main 7a4889657 (each with its dangling worktree `.git` removed). shellcheck (installer `*.sh`, `tests/*.sh`, `vm/*.sh`) and `bash -n` on the changed scripts: clean on both. This tree: policy 143, headscale 7, private_network 35, setup 152, memory 33, medical 15, toolchains 55, officer_code_gateway 1, agentsview 8, web 17, crew_mapping 4, fleet_checkout 8, subspace_irc 17, subspace_token 12, deployment_repo 7 OK; sessions 52 with only `test_the_default_modes_render_byte_for_byte_as_before`. origin/main: the same golden failure, plus its `subspace_irc` timing flake on this run. `smoke.sh` passes every step up to the pre-existing `fixture.py local` stop.

## Follow-up: thermo-nuclear re-review of 86c080c7d

- Blocking, one table of fleet service ports: `validate()` (`runtime.py:1573–1598`) resolves every service's port once (`stargate-api` falls back to `STARGATE_API_PORT` whether or not `stargate.api` is set; `agentsview-history` once, also used for `view["historyPort"]`) and derives `services` (enabled subset) and `protected` (all ports, `loopback_api_ports(api)`, `engine_ports()`). `loopback_api_ports()` (`:3183`) covers url, agentUrl and agentMcpUrl for both `occupied` and `protected`; `LOOPBACK_HOSTS` (`:115`) replaces the four host sets in `runtime.py` and three in `fleet_setup.py` (`:2672`, `:3563`, `:3835`), `::1` included everywhere and in `loopback_api()`; `STARGATE_API_PORT` moves from `fleet_setup.py` to `runtime.py`; `ENGINE_PORTS` is shared by `engine_ports()` and `allocate_ports()`.
- Advisories: `web.management_hash(caddy, cache, key)` with `web.MANAGEMENT_HASH`, unlinked when the panel is off; `web.panel_path()`; `Context.panel` required (None without the panel); `KEYS_FOLDER`; `web.LOCAL_DEMO_NETWORK` beside `REPLACED_DEMO_FILES` and `migrate()` without `demo`; `web.Officer` replaces the tuple; `Plan.privileged` is true only for a listener below `PRIVILEGED_PORTS` (1024). install.sh's uninstall exception is unchanged.
- Rendering against 86c080c7d's `web.py`, same sites (read-gateway Stargate site, two-host panel on 8443, previews, overlay `api` on 18444, raw port), with and without OfficerCode: Caddyfile, files and endpoints identical; `privileged` True → True with 443 listeners, True → False with only 8443 and 18444.
- Tests: `policy_test.py` 144 (new `test_loopback_api_endpoints_are_read_the_same_way_everywhere`; the panel test checks the hash cache goes when the panel is off; the hash test runs `web.management_hash` with the pinned Caddy, file mode 0600), `web_test.py` 17 (Officer, privileged False with only high ports, migrate with `LOCAL_DEMO_NETWORK` patched).
- Container run (ubuntu:24.04, pinned Caddy 2.11.9) against this tree and origin/main: shellcheck and `bash -n` clean; policy 144, headscale 7, private_network 35, setup 152, memory 33, medical 15, toolchains 55, officer_code_gateway 1, agentsview 8, web 17, crew_mapping 4, fleet_checkout 8, subspace_token 12, deployment_repo 7 OK; sessions' golden failure and subspace_irc's timing failure, both also failing on origin/main in the same run. `smoke.sh` passes up to the pre-existing `fixture.py local` stop. pyflakes: only origin/main's warning in `policy_test.py`.
- Line counts (86c080c7d → now): `lib/runtime.py` 5110 → 5102, `vm/fleet_setup.py` 4813 → 4813, `lib/web.py` 778 → 817.

## Follow-up: model reviews of 9c994f132

- 1 (P1, verified) Guided setup refused `stargate` sites: `planned_run_inputs` passed the Fleet API as off. Fixed: `fleet_api_choice()` (`vm/fleet_setup.py:2273`) decides at `:3955`, before any plan, from `--stargate-api`, the release tag, or the pinned commit's file list (`stargate_files()`, `:2637`, the same one-commit fetch `stargate_agents()` used); plan, preflight, install and the rename's switch check (`:4454`) use it, and the post-install `confirm_fleet_api(True, …)` checks the installed checkout. The second install for an auto pinned commit is gone.
- 2 (P1, verified) Ingress removal and isolation before the site check. Fixed: the preflight runs on every real run (`:4042`), before `private_network.remove()` (`:4045`), `ingress.quiesce`, `lockdown.sh isolate` and the API; answers saved earlier keep the old `privateNetwork` until ingress is off (`:3958`). Hosted-API runs now also get this check (two rename tests count one more dry run).
- 3 (P2, verified) Stopped engine's port. Fixed: `web.config(..., engines=)` refuses a site port or raw upstream that is an allocated engine port, naming the officer (`lib/web.py:208–212`, `:245`); `runtime.py:1599` passes `engine_ports()` by officer.
- 4 (P2, verified) Web UID to unnamed services. Fixed: `network.rules(web=)` (`lib/network.py:73`) rejects `ss-fleet-web` on loopback TCP except `web.local_ports()` (`lib/web.py:173`); `render_firewall(cfg, engines)` (`runtime.py:3366`, `:3413`).
- 5 (P2, verified) Migration racing the old publisher. Fixed: `migrate(..., stop_publisher)` stops `preview-publisher` (`runtime.stop_units`, only where systemd runs) before the walk, once, behind `/etc/subspace-fleet/web-previews-shared` (`lib/web.py:815–834`); the install starts it again.
- 6 (P2, verified) Audit passed with a recorded listener unbound. Fixed: `vm/audit.sh:148–155` FAILs each recorded listener Caddy does not hold (skipped when `ss` failed, which already FAILs).
- 7 (P3, verified) Read gateway on `api` replaced Host. Fixed: one `host` setting for both branches (`lib/web.py:711`); the live test serves an `api` read-gateway site and sees the client's name, and the agentsview gateway still sends `127.0.0.1:<port>`.
- 8 (P3, verified) Symlink swap during the root walk. Fixed: `os.fwalk` and `share(folder_fd, name)` open each entry `O_RDONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC` with `dir_fd`, skip `ELOOP`/`ENOENT`/`ENXIO` and anything not a file or folder, and `fstat`/`fchown`/`fchmod` the descriptor (`lib/web.py:837`); behind the marker above.
- 9 (P3, verified) Over-long management key. Fixed: with a management site, prepare refuses a key over 72 characters (`runtime.py:1932`).

Landing: #190 merged at 9c994f132, so these fixes are a follow-up PR, cherry-picked (from 960b6ae8f) onto main after #194 (94247f937). #194's `requested_fleet_api()` turned the Fleet API on in the plan for an auto setting when the installed fleet.json had `fleetCheckout`, without looking at the commit; `fleet_api_choice()` subsumes it (a commit with the Fleet API gives the same answer, one without is refused by the installer's check before anything changes, instead of after the install), so it is removed, its test now asks `fleet_api_choice()` about the compatible dispatch commit, and `planned_run_inputs` keeps #194's keyword-only `stargate_api`, now required.

Evidence:
- `setup_test.py` (162 on top of #194): refused preflight leaves ingress running, leaves ingress it was asked to remove (answers still say on), refuses before isolation with no ingress and no API, ingress without an API refused before anything runs, and a `stargate` site planned and installed with the same Fleet API for `--stargate-api on`, an auto pin with the server and one without; `fleet_api_choice` against a local Git fixture.
- Saturn (installed from origin/main 7a4889657; hosted API with `api.enrolment`, `stargate.api` and `fleetCheckout`): every guided rerun failed in the installer's check with `fleetCheckout requires signed Subspace access and Stargate's Fleet API.`, because the planned inputs had the Fleet API off. `setup_test.py` `test_a_rerun_of_an_installed_fleet_with_fleet_checkout_keeps_its_fleet_api` reruns such a fleet (repositories and `fleetCheckout` from its installed fleet.json, a pinned Stargate, no enrolment token given) as a dry run and a real run, with and without `--stargate-api on`: every check and the install validate with `fleetCheckout`, `stargate.api` 8484 and `api.enrolment`, and `hosted_checks` gets no token. With `planned_run_inputs` forced back to the Fleet API off, all four cases fail with saturn's message.
- `policy_test.py` 145: engine port refused as site port and upstream; 73-character key refused with a panel, accepted without; firewall rule `meta skuid 705 tcp dport != { 53, 443, 8080, 8317 }` (dashboard 8070, Stargate 8484 and engine 4096 denied).
- `web_test.py` 18: `local_ports` with and without OfficerCode; publisher stopped once, marker; mid-walk removal and symlink swap leave the link's target 0600; live Host on both `api` sites.
- `private_network_test.py` 35: a missing recorded listener FAILs.
- Kernel check (privileged ubuntu:24.04, nftables): `network.rules(..., web=(uid, {53, 443, 8080, 8317, 9000}))` loaded with `nft -f`; with listeners on 8070, 8080, 8317, 4096, 6667 and 9000, `ss-fleet-web` reaches 8080, 8317 and 9000 only, and another account reaches 4096, 6667 and 9000 (8070, 8080 and 8317 are guarded for it).
- `smoke.sh` (its container has no nftables privileges, so the live part is skipped there; it passes up to the pre-existing `fixture.py local` stop, as origin/main): `check_firewall` under kernel nftables connects as `ss-fleet-web` to its named upstreams (8080, 8317) and is refused at the dashboard and at an unguarded test port that `nobody` reaches.
- Line counts (9c994f132 → now): `lib/runtime.py` 5102 → 5113, `vm/fleet_setup.py` 4813 → 4839, `lib/web.py` 817 → 857.
- Container run (ubuntu:24.04, pinned Caddy 2.11.9): shellcheck and `bash -n` clean; policy 145, headscale 7, private_network 35, setup 157, memory 33, medical 15, toolchains 55, officer_code_gateway 1, agentsview 8, web 18, crew_mapping 4, fleet_checkout 8, subspace_token 12, deployment_repo 7 OK; sessions' golden failure and subspace_irc's timing failure, as on origin/main. pyflakes: only warnings origin/main also has.
