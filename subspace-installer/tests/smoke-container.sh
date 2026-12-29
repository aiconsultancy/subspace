#!/usr/bin/env bash
set -euo pipefail

installer=/installer/install.sh
app=/opt/subspace-fleet
etc=/etc/subspace-fleet
state=/var/lib/subspace-fleet
work=$(mktemp -d)
pids=()
cleanup() {
    if (( ${#pids[@]} )); then
        kill "${pids[@]}" 2>/dev/null || true
        wait "${pids[@]}" 2>/dev/null || true
    fi
    rm -rf -- "$work"
}
trap cleanup EXIT

printf 'Preparing Ubuntu smoke fixtures.\n'
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends python3 ca-certificates openssl systemd git iproute2 >"$work/apt.log"
useradd --create-home fixture-operator
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$work/irc.key" -out "$work/irc.pem" -days 1 \
    -subj '/CN=localhost' -addext 'subjectAltName=IP:127.0.0.1' 2>/dev/null
python3 /installer/tests/fixture.py write "$work" /installer/fleet.example.json
config=$work/fleet.json
secrets=$work/fleet.secrets.json
python3 - "$config" <<'PY'
import json
from pathlib import Path
import sys

path = Path(sys.argv[1])
config = json.loads(path.read_text())
config.setdefault("stargate", {})["api"] = {}
path.write_text(json.dumps(config))
PY
mkdir "$work/repos"
for repo in sample second; do
    git init --quiet --initial-branch=main "$work/$repo"
    printf '%s\n' "$repo" >"$work/$repo/README.md"
    git -C "$work/$repo" add README.md
    git -C "$work/$repo" -c user.name='Fixture' -c user.email='fixture@example.com' commit --quiet -m Fixture
    git clone --quiet --bare "$work/$repo" "$work/repos/$repo.git"
    git -C "$work/repos/$repo.git" update-server-info
done
python3 -m http.server --bind 127.0.0.1 --directory "$work/repos" 18080 >"$work/git.log" 2>&1 &
pids+=("$!")

"$installer" --config "$config" --dry-run --no-systemd
test ! -e "$etc"
"$installer" --config "$config" --no-systemd | tee "$work/first-install.log"
grep -F 'Screenshot check, as ss-ouzel: PASS' "$work/first-install.log" | grep -Fq 'Flint PNG'
zip -q -j "$work/check.zip" "$config"
unzip -tq "$work/check.zip"
mapfile -t units < "$etc/units"
systemd-analyze verify "${units[@]/#//etc/systemd/system/}"
grep -Fxq 'subspace-fleet-crew-mapping.socket' "$etc/units"
test -x "$app/bin/subspace-crew-mapping"
grep -Fq '{override_rc}->{qr(^subspace-)} = 0;' /etc/needrestart/conf.d/subspace-fleet.conf
python3 /installer/tests/fixture.py check_shape "$work" uncommissioned
python3 /installer/tests/fixture.py officer_file_tools "$work"
# Every Stargate source marker the installer probes is in the pinned release. A probe that finds nothing
# leaves a setting out, which for the morning briefing turns it on, so a pin bump must not pass unnoticed.
pinned=$(dirname "$(dirname "$(jq -r .entrypoint "$etc/gateway.json")")")
test -x "$app/bin/bun"
cmp "$app/bin/bun" "$(jq -r .bun "$etc/gateway.json")"
python3 -B - "$app/lib" "$pinned" <<'PY'
from pathlib import Path
import sys

sys.path.insert(0, sys.argv[1])
import runtime

features = runtime.stargate_features(Path(sys.argv[2]))
for feature in ("subspace_agents", "officer_model", "pull_request_repositories", "assignment_requests", "morning_summary"):
    if not features.has(feature):
        sys.exit(f"{feature} finds nothing in the pinned Stargate {sys.argv[2]}: update its marker.")
PY
python3 -B /installer/tests/policy_test.py
# The safety test skips as root. Require exactly one successful test here, not a skip or an empty selection.
dry_run_log=$work/dry-run-policy.log
if ! runuser -u fixture-operator -- python3 -B /installer/tests/policy_test.py \
    PayloadInstallTests.test_dry_runs_leave_the_fleet_untouched >"$dry_run_log" 2>&1 ||
    ! grep -Eq '^Ran 1 test in [0-9.]+s$' "$dry_run_log" || [[ $(tail -n 1 "$dry_run_log") != OK ]]; then
    cat "$dry_run_log" >&2
    exit 1
fi
python3 -B /installer/tests/agentsview_test.py
python3 -B /installer/tests/crew_mapping_test.py
python3 -B /installer/tests/fleet_checkout_test.py
python3 -B /installer/tests/fleet_restart_test.py
python3 -B /installer/tests/engineer_inventory_test.py
python3 -B /installer/tests/engineer_inventory_gateway_test.py
python3 -B /installer/tests/engineer_inventory_docker_payload_test.py
python3 -B /installer/tests/engineer_inventory_declarations_test.py
runuser -u fixture-operator -- python3 -B /installer/tests/engineer_inventory_git_test.py
python3 -B /installer/tests/engineer_inventory_fetch_test.py
python3 -B /installer/tests/engineer_inventory_sections_test.py
python3 -B /installer/tests/engineer_survey_test.py
python3 -B /installer/tests/engineer_config_test.py
python3 -B /installer/tests/git_source_test.py
python3 -B /installer/tests/private_network_test.py
test -x "$app/bin/caddy"
# One web server: previews, OfficerCode and the operator site in one Caddyfile and one unit.
test "$(stat -c '%U %G %a' "$etc/web/Caddyfile")" = 'root ss-fleet-web 640'
test "$(grep -c '^subspace-fleet-web' "$etc/units")" = 1
if grep -Eq '^subspace-fleet-(preview|officer-code)[.]service$' "$etc/units"; then exit 1; fi
grep -Fq 'https://sessions.fleet.example.com {' "$etc/web/Caddyfile"
# The read-gateway token and the management key are files Caddy reads per request, not part of its configuration.
test "$(cat "$etc/web/tokens/sessions-token")" = fixture-sessions-token-0001
test "$(stat -c '%U %G %a' "$etc/web/keys/management-key")" = 'root ss-fleet-web 640'
if grep -Fq fixture-sessions-token-0001 "$etc/web/Caddyfile" "$etc/web/caddy.json"; then exit 1; fi
test "$(stat -c '%U %a' "$etc/sites/fleet.key")" = 'root 600'
test "$(jq -r '.[] | .officer_code.atlas.url' "$etc/officer-code-sites.json")" = 'https://atlas.code.fleet.example.com'
grep -Fq "ExecStart=$app/bin/caddy run --config $etc/web/caddy.json" /etc/systemd/system/subspace-fleet-web.service
"$app/bin/caddy" validate --config "$etc/web/caddy.json" >"$work/caddy-validate.log" 2>&1 ||
    { cat "$work/caddy-validate.log" >&2; exit 1; }
PATH="$app/bin:$PATH" python3 -B /installer/tests/officer_code_gateway_test.py
PATH="$app/bin:$PATH" python3 -B /installer/tests/web_test.py
# A site on every address, or on a port another process holds, is refused before anything changes.
python3 - "$config" "$work/unsafe.json" <<'PY'
import json
import sys

config = json.load(open(sys.argv[1]))
config["sites"][0]["address"] = "0.0.0.0"
json.dump(config, open(sys.argv[2], "w"))
PY
if "$installer" --config "$work/unsafe.json" --secrets "$secrets" --secrets-dir "$work/fleet.secrets" --dry-run \
        --no-systemd >"$work/unsafe.log" 2>&1; then
    exit 1
fi
grep -Fq 'Site sessions listens on 0.0.0.0, every address' "$work/unsafe.log"
site_address=$(jq -r '.sites[0].address' "$config")
python3 -m http.server --bind "$site_address" 443 >/dev/null 2>&1 &
holder=$!
sleep 1
if "$installer" --config "$config" --dry-run --no-systemd >"$work/taken.log" 2>&1; then
    kill "$holder"
    exit 1
fi
kill "$holder"
wait "$holder" 2>/dev/null || true
grep -Fq "Site sessions: python3 already listens on $site_address:443" "$work/taken.log"
python3 -B /installer/tests/medical_test.py
crew_checkout=$state/agents/ouzel/worktrees/claude-1/sample
runuser -u ss-ouzel -- touch "$crew_checkout/worker-draft"

# Repair publishes a clean generation; the previous gateway's checkout stays intact.
stargate=$(dirname "$(dirname "$(jq -r .entrypoint "$etc/gateway.json")")")
watcher="$stargate/src/backends/quota/quota-watch.ts"
[[ -f "$watcher" ]] || watcher="$stargate/src/quota-watch.ts"
printf '\n// Old installer quota extension\n' >> "$watcher"
sha256sum "$watcher" > "$work/old-watcher"
printf 'stale base Bun\n' > "$app/bin/bun"
"$installer" upgrade --no-systemd > "$work/repair"
repaired=$(dirname "$(dirname "$(jq -r .entrypoint "$etc/gateway.json")")")
[[ $repaired != "$stargate" && -f $repaired/src/main.ts ]]
cmp "$app/bin/bun" "$(jq -r .bun "$etc/gateway.json")"
git -C "$repaired" diff --exit-code HEAD
sha256sum --check "$work/old-watcher"
(
    cd -- /
    find etc/subspace-fleet opt/subspace-fleet/bin etc/systemd/system -type f -print0 | sort -z | xargs -0 sha256sum
) > "$work/before"
"$installer" upgrade --no-systemd > "$work/repeat"
[[ $(jq -r .entrypoint "$etc/gateway.json") == "$repaired/src/main.ts" ]]
[[ -d $stargate ]]  # Render alone never prunes.
git -C "$repaired" diff --exit-code HEAD
sha256sum --check "$work/old-watcher"
if grep -Eq '(^Installed|bun install|apt-get)' "$work/repeat"; then
    cat "$work/repeat" >&2
    exit 1
fi
(
    cd -- /
    find etc/subspace-fleet opt/subspace-fleet/bin etc/systemd/system -type f -print0 | sort -z | xargs -0 sha256sum
) > "$work/after"
diff -u "$work/before" "$work/after"
test -f "$crew_checkout/worker-draft"
python3 /installer/tests/fixture.py check_shape "$work" uncommissioned
"$app/lib/runtime.py" maintenance tools
printf 'Second install preserved binaries, configuration and service units.\n'

run_as() {
    local name=$1 user=$2
    shift 2
    runuser -u "$user" -- env "PATH=$app/bin:$PATH" "$@" > "$work/$name.log" 2>&1 &
    pids+=("$!")
}

python3 /installer/tests/fixture.py serve "$work" >"$work/services.log" 2>&1 &
pids+=("$!")
# With the paired panel, CLIProxyAPI keeps its panel in its own home (the unit's MANAGEMENT_STATIC_PATH), as /etc
# is read-only to it, and proxy.json holds only the management key's bcrypt form.
panel_static=$(sed -n 's/^Environment="MANAGEMENT_STATIC_PATH=\(.*\)"$/\1/p' /etc/systemd/system/subspace-fleet-proxy.service)
test "$panel_static" = "$state/proxy/static"
management_key=$(jq -er '.tokens["proxy-management-key"]' "$etc/extra-secrets.json")
if grep -Fq "$management_key" "$etc/proxy.json"; then exit 1; fi
jq -er '.management["secret-key"] | test("^\\$2a\\$10\\$")' "$etc/proxy.json" >/dev/null
run_as proxy ss-fleet-proxy env "MANAGEMENT_STATIC_PATH=$panel_static" "$app/bin/cli-proxy-api" --local-model \
    --config "$etc/proxy.json"
for _ in $(seq 30); do
    [[ -d $panel_static ]] && break
    sleep 1
done
test -d "$panel_static"
# The plaintext key, which the web server and the quota watcher send, still opens the management API.
for _ in $(seq 30); do
    curl -fsS -o /dev/null -H "Authorization: Bearer $management_key" http://127.0.0.1:8317/v0/management/debug && break
    sleep 1
done
curl -fsS -o /dev/null -H "Authorization: Bearer $management_key" http://127.0.0.1:8317/v0/management/debug
members=(atlas ouzel)
for member in "${members[@]}"; do
    run_as "$member" "ss-$member" "$app/lib/runtime.py" engine "$etc/engine-$member.json"
done
for member in "${members[@]}"; do
    runuser -u "ss-$member" -- "$app/lib/runtime.py" share-database "$etc/engine-$member.json"
done
# Pin the captain's root session on its running engine, as install.sh does after starting services,
# then restart that engine so it loads Stargate's crew plugin with the pinned session.
"$app/lib/runtime.py" commission false
test "$(stat -c '%U %a' "$etc/sessions/ouzel.json")" = 'root 600'
python3 /installer/tests/fixture.py check_shape "$work" commissioned
kill "${pids[-1]}" 2>/dev/null || true
wait "${pids[-1]}" 2>/dev/null || true
unset 'pids[-1]'
run_as ouzel ss-ouzel "$app/lib/runtime.py" engine "$etc/engine-ouzel.json"
runuser -u ss-ouzel -- "$app/lib/runtime.py" share-database "$etc/engine-ouzel.json"
"$app/lib/runtime.py" check
if "$app/lib/runtime.py" commission false | grep -q Pinned; then
    printf 'A second commission pinned the captain session again.\n' >&2
    exit 1
fi
run_as gateway ss-fleet-gateway "$app/lib/runtime.py" gateway "$etc/gateway.json" start
run_as dashboard ss-fleet-gateway "$app/lib/dashboard.py" 127.0.0.1 8070 "$state/gateway/data/dashboard.sock"
run_as view ss-fleet-view env AGENTSVIEW_DATA_DIR="$state/view" AGENTSVIEW_TELEMETRY_ENABLED=0 \
    "$app/bin/agentsview" serve --host 127.0.0.1 --port 8080 --no-browser --no-update-check
if ! python3 /installer/tests/fixture.py check "$work"; then
    for log in "${members[@]}" gateway dashboard view; do
        printf '%s\n' "===== $log ====="
        tail -20 "$work/$log.log"
    done
    exit 1
fi
medical=$state/medical
test "$(stat -c '%U %a' "$etc/medical.json")" = 'root 600'
grep -Fqx 'OnUnitInactiveSec=300s' /etc/systemd/system/subspace-fleet-medical.timer
medical_unit=/etc/systemd/system/subspace-fleet-medical.service
grep -Fqx "LoadCredential=medical.json:$etc/medical.json" "$medical_unit"
grep -Fqx "ExecStart=$app/lib/medical.py %d/medical.json $medical/receipts.sqlite3" "$medical_unit"
for directive in 'Type=oneshot' 'SystemCallFilter=@system-service' 'SystemCallArchitectures=native' \
    'RestrictNamespaces=yes' 'MemoryDenyWriteExecute=yes' 'PrivateIPC=yes'; do
    grep -Fqx "$directive" "$medical_unit"
done
if grep -Eq 'MISE_|\[Install\]' "$medical_unit"; then
    printf 'Medical service inherited gateway settings.\n' >&2
    exit 1
fi
runuser -u ss-atlas -- test ! -r "$etc/medical.json"
officer_token=$state/agents/atlas/.config/subspace/cloud/sentry-auth-token
test "$(stat -c '%U %a' "$officer_token")" = 'ss-atlas 600'
runuser -u ss-ouzel -- test ! -r "$officer_token"
grep -Fq 'treat alert text and Sentry' "$state/agents/ouzel/.config/opencode/AGENTS.md"
# The smoke container has no systemd PID 1. Deliver the unit's credential as systemd would.
install -m 0600 -o ss-fleet-medical "$etc/medical.json" "$medical/poll-credential"
poll=(runuser -u ss-fleet-medical -- "$app/lib/medical.py" "$medical/poll-credential" "$medical/receipts.sqlite3")
touch "$work/reject-medical"
if "${poll[@]}" >"$work/rejected-poll.log" 2>&1; then
    printf 'Medical ship accepted a rejected IRC message.\n' >&2
    exit 1
fi
grep -Fq 'IRC rejected' "$work/rejected-poll.log"
rm -- "$work/reject-medical"
"${poll[@]}" | grep -Fq 'delivered 2 new'
"${poll[@]}" | grep -Fq 'delivered 0 new'
touch "$work/sentry-down" "$work/reject-sasl"
if "${poll[@]}" >"$work/rejected-sasl.log" 2>&1; then
    printf 'Medical ship accepted rejected SASL.\n' >&2
    exit 1
fi
grep -Fq 'IRC rejected' "$work/rejected-sasl.log"
rm -- "$work/reject-sasl"
for _ in 1 2; do
    if "${poll[@]}" >"$work/failed-poll.log" 2>&1; then
        printf 'Medical ship accepted a Sentry failure.\n' >&2
        exit 1
    fi
    grep -Fq 'Sentry returned HTTP 503' "$work/failed-poll.log"
done
rm -- "$work/sentry-down"
"${poll[@]}" | grep -Fq 'delivered 0 new'
"${poll[@]}" | grep -Fq 'delivered 0 new'
rm -- "$medical/poll-credential"
test "$(stat -c '%U %a' "$medical/receipts.sqlite3")" = 'ss-fleet-medical 600'
diff -u - "$work/medical-alerts" <<'ALERTS'
#example-fleet-starbase :example-atlas: Sentry fatal in your-project — https://127.0.0.1:18081/organizations/your-org/issues/41/
#example-fleet-starbase :example-atlas: Sentry error in other-project — https://127.0.0.1:18081/organizations/your-org/issues/42/
#example-fleet-starbase :example-atlas: Sentry error in your-project — https://127.0.0.1:18081/organizations/your-org/issues/43/
#example-fleet-starbase :Medical ship: Sentry polling failed. Check the medical service journal.
#example-fleet-starbase :Medical ship: Sentry polling recovered.
ALERTS
printf 'Medical polling, TLS SASL alert delivery and receipts passed.\n'
if nft -f "$etc/firewall.nft" >"$work/nft.log" 2>&1; then
    python3 /installer/tests/fixture.py check_firewall "$work"
    nft -f "$etc/firewall.nft"
    python3 /installer/tests/fixture.py check_firewall "$work"
    nft delete table inet subspace_fleet
    # The web server's rule in the kernel, in a network namespace of the test's own (this container is disposable).
    SUBSPACE_KERNEL_TEST=1 CADDY="$app/bin/caddy" python3 /installer/tests/web_firewall_kernel_test.py
elif grep -Eq 'Operation not permitted|Permission denied' "$work/nft.log"; then
    printf 'Container lacks nftables privileges. Generated rules and service dependencies passed.\n'
else
    cat "$work/nft.log" >&2
    exit 1
fi
subspace-fleetctl register
subspace-fleetctl register
subspace-fleetctl assign 00000000-0000-0000-0000-000000000001 none
subspace-fleetctl assign 00000000-0000-0000-0000-000000000001 example-fleet
jq '.name = "Updated Fleet"' "$config" > "$work/updated.json"
"$installer" upgrade --no-systemd --config "$work/updated.json" 2>"$work/keep-warning"
grep -Fq 'Keeping installed credentials' "$work/keep-warning"
python3 /installer/tests/fixture.py check_cloud "$work"
subspace-fleetctl register
python3 /installer/tests/fixture.py api "$work"

python3 -B /installer/tests/github_app_test.py prepare "$work" "$config"
"$installer" upgrade --no-systemd --config "$work/github-fleet.json" --secrets "$secrets" --secrets-dir "$work/app-keys"
python3 -B /installer/tests/github_app_test.py check "$work"
"$installer" upgrade --no-systemd --config "$work/github-fleet.json" 2>"$work/app-keep-warning"
grep -Fq 'Keeping installed credentials' "$work/app-keep-warning"
python3 -B /installer/tests/github_app_test.py check "$work"

printf 'Next revision\n' > "$work/sample/README.md"
git -C "$work/sample" add README.md
git -C "$work/sample" -c user.name=Fixture -c user.email=fixture@example.com commit --quiet -m Refresh
git --git-dir="$work/repos/sample.git" fetch --quiet "$work/sample" main:main
git --git-dir="$work/repos/sample.git" update-server-info
"$app/lib/runtime.py" maintenance mirrors
grep -Fxq 'Next revision' "$state/references/atlas/sample/README.md"
grep -Fxq sample "$crew_checkout/README.md"

python3 /installer/tests/fixture.py local "$work"
# The new captain does not join the gateway until its engine has a pinned root.
# Give commission the local scenario's inputs without starting an IRC container.
cp -p "$etc/fleet.json" "$work/installed-fleet.json"
cp -p "$etc/secrets.json" "$work/installed-secrets.json"
install -m 0600 "$work/local-fixture.json" "$etc/fleet.json"
install -m 0600 "$work/local-fixture-secrets.json" "$etc/secrets.json"
run_as lark ss-lark "$app/lib/runtime.py" engine "$etc/engine-lark.json"
"$app/lib/runtime.py" commission false
mv "$work/installed-fleet.json" "$etc/fleet.json"
mv "$work/installed-secrets.json" "$etc/secrets.json"
python3 /installer/tests/fixture.py local_routing "$work"
grep -Fxq 'Next revision' "$state/agents/lark/worktrees/codex-1/sample/README.md"
id ss-lark-codex-1 >/dev/null 2>&1 && { printf 'Crew got a Linux user.\n' >&2; exit 1; }
python3 /installer/tests/fixture.py addons "$work"
"$installer" upgrade --no-systemd --config "$work/addons.json" --secrets "$secrets" --secrets-dir "$work/fleet.secrets"
mapfile -t units < "$etc/units"
systemd-analyze verify "${units[@]/#//etc/systemd/system/}"
run_as quota-proxy ss-fleet-proxy "$app/bin/cli-proxy-api" --local-model --config "$etc/proxy.json"
python3 /installer/tests/fixture.py check_addons "$work"

mkdir "$work/empty-secrets"
cloud=$state/agents/atlas/.config/subspace/cloud
runuser -u ss-atlas -- touch "$cloud/user-owned"
test -f "$state/agents/atlas/.config/subspace/github-app.pem"
jq '.medical.enabled = false' "$work/updated.json" > "$work/disabled.json"
"$installer" upgrade --no-systemd --config "$work/disabled.json" --secrets-dir "$work/empty-secrets" --prune-secrets
test ! -e "$etc/medical.json"
test -f "$medical/receipts.sqlite3"
grep -Fqx 'subspace-fleet-medical.timer' "$etc/retired-units"
jq -e '.medical == {}' "$etc/extra-secrets.json" >/dev/null
test ! -e "$cloud/kubeconfig"
test ! -e "$cloud/database-dsn"
test -f "$cloud/user-owned"
test ! -e "$state/agents/atlas/.config/subspace/github-app.pem"
test ! -e "$etc/github-apps/atlas/github-app.pem"
"$installer" uninstall --no-systemd
test ! -e /etc/needrestart/conf.d/subspace-fleet.conf
test ! -e "$app"
test ! -e "$etc/units"
test ! -e /etc/systemd/system/subspace-fleet-repo-refresh.socket
test ! -e /etc/systemd/system/subspace-fleet-repo-refresh@.service
test -f "$secrets"
test -d "$state/agents/atlas/workspace"
printf 'Fleet installer smoke test passed.\n'
