#!/usr/bin/env bash
# Screenshot evidence from the debug capture build, isolated from the real
# user. Usage: scripts/capture.sh <out-dir> [steps]
#
# steps is SUBSPACE_CAPTURE_STEPS (see AGENTS.md), default
# "wait:5000;shot:main". Use link:<space-id>,<url> for an internal Space
# route, after a wait: if its fixture data must load first.
# The app starts in the background from an empty
# environment and sees only fixtures: a new HOME and XDG folders, a gh
# config with the fictional octo-dev accounts and a gh that hands out
# fixture tokens, the fictional GitHub and Subspace API servers on loopback (so no
# real API or credentials; the GitHub one also answers Sign in with GitHub,
# whose debug-build tokens stay in a file in the fixture home), no token
# variables and no login-shell PATH. Never launch a capture any other way: `open` passes the caller's
# environment to the app, and XDG_CONFIG_HOME alone exposes the real gh
# accounts.
#
# Optional:
#   CAPTURE_THEME=<name>       saved appearance.theme (default: none saved, which shows Cupertino Dark)
#   CAPTURE_FIRST_RUN=1        no state.json or config.json, as at a new install's first start;
#                              it refuses the options below that write them
#   CAPTURE_STATE='{...}'      keys merged into state.json
#   CAPTURE_CONFIG='{...}'     keys merged into config.json, such as boards
#                              (Linux rejects a webBoards.fleet-console entry)
#   CAPTURE_STARTUP_FAILURE=1 capture the missing Headscale profile for device pairing;
#                              use system for a missing sign-in invite or headscale-error
#                              for unreadable embedded network settings
#   CAPTURE_RUNS_DELAY=<secs>  hold each Actions run list
#   CAPTURE_ITEM_DELAY=<secs>  hold each GitHub issue or pull request detail read
#   CAPTURE_IRC_CONFIG=<file>  IRC board config; use scripts/irc-test-server.sh
#   CAPTURE_TSX_PACKAGE=<file> a TSX Spaces package, such as mise run tsx-package's output,
#                              kept under its app ID as the Space keeps an install
#   CAPTURE_TSX_KEY=<key id>   with CAPTURE_TSX_PACKAGE, its release key ID: the install is then
#                              recorded as `capture`, so CAPTURE_CONFIG can grant its capabilities
#   CAPTURE_SAMPLE_DATA=1      show the shared sample data (subspace-web/src/mocks, as in the web app's
#                              mock mode and the public demo) in place of the Subspace API fixture,
#                              and the same story from the GitHub and Fleet API fixtures, seen by ada;
#                              it refuses the options below and above that change the API fixture
#   CAPTURE_NO_GH=1            no gh accounts, as for a user without the GitHub CLI
#   CAPTURE_NO_API=1           no Subspace API variables for the app, for a build with no API
#                              backend (SUBSPACE_BUILD_CONFIG naming {"api_backend": "none"}),
#                              which refuses to start with them
#   CAPTURE_NO_UPDATES_STREAM=1   the Subspace API fixture has no live updates stream
#   CAPTURE_NO_EVIDENCE=1      the Subspace API fixture has no issue evidence routes
#   CAPTURE_RELATIONS_UNAVAILABLE=1  omit embedded relations and refuse the separate read
#   CAPTURE_DECISION_SCENARIO=<normal|missing|forbidden|unavailable|conflict|paging|choices>  Decisions fixture
#   CAPTURE_IRC_CREDENTIAL=1   the Subspace API fixture issues fictional IRC sign-ins, so Channels
#                              keeps a network for each server the fixture's fleets use
#   CAPTURE_MANAGED_IRC=1     start loopback Ergo with the real IRC auth hook and one initiative;
#                              use credential-error to show the failed credential read
#   CAPTURE_INITIATIVE_SETTINGS=1  let the fictional administrator edit initiative settings
#   CAPTURE_HEADSCALE_SETTINGS=1  show the Headscale settings with paired fixture devices
#   CAPTURE_PHONE_PAIRING=<creating|showing|expired|unconfirmed|paired|failed|signin-only>  the Headscale
#                              settings, with Pair a phone or tablet in that state
#   CAPTURE_FLEET_CHECKOUT=1  enable the repository checkout settings for the fixture admin
#   CAPTURE_NO_MEMBERSHIPS=1   the Subspace API fixture's person belongs to no initiative
#   CAPTURE_API_UNREACHABLE=1  the app's Subspace API address is a loopback port nothing listens on,
#                              so every read finds the API unreachable
#   CAPTURE_INITIATIVES_DELAY=<secs>  the Subspace API fixture holds each memberships read
#   CAPTURE_CHANGE_AFTER=<s>   the fixture retitles SUB-1 after <s> seconds, as a change elsewhere
#   CAPTURE_FLEET=1            the fixture adds the neutral FLT project and the demo world's NAV, MAP,
#                              WARP and RELAY issues for web Space evidence
#   CAPTURE_FLEET_SITES=<file> copy a fictional fleet-sites.json beside the fixture connection file
#   CAPTURE_SHARED_FLEETS=1   give the fleet fixture initiative a second assigned fleet
#   CAPTURE_SECONDARY_FLEET_IRC_PORT=<port>  put the fixture's second fleet on another loopback server
#   CAPTURE_MEMBER_MANAGEMENT=1  show Projects membership controls with fictional people
#   CAPTURE_FLEET_API=1        a fictional Stargate Fleet API (the aurora fleet) on loopback; saves the
#                              Settings > Fleets token and configures the built-in Fleet Console on
#                              macOS. With CAPTURE_FLEET=1 the API's aurora fleet, or with
#                              CAPTURE_SAMPLE_DATA=1 the Example fleet, records the address as its
#                              fleetApiUrl, so the app uses it
#   CAPTURE_FLEET_REFUSE_DIFF_PAGES=1  still fleet with busy file continuations (Retry-After: 30);
#                              requires CAPTURE_FLEET_API=1
#   CAPTURE_FLEET_ENGINEER=<omitted|healthy|canary|halted|deferred>  the aurora fleet's fictional Engineer
#                              status in its fleet document; omitted (the default) sends no field, as an
#                              older gateway does. Requires CAPTURE_FLEET_API=1
#   CAPTURE_FLEET_TICK=<secs>  seconds between fictional crew changes (0 holds the fixture still)
#   CAPTURE_FLEET_STALE=1      serve a retained fleet overview to exercise Starbase refresh
#   CAPTURE_CREW_DETAIL_MODE=<full|old-200|not-found|over-cap|checkout-update>  the Fleet crew fixture mode
#   CAPTURE_FLEET_IRC_PORT=<port>  with CAPTURE_FLEET=1, advertise the loopback Ergo fixture
#   CAPTURE_FLEET_TOKEN=<saved|none|moved>  with CAPTURE_FLEET_API=1, the aurora fleet's Settings > Fleets
#                              token: saved for the fixture's address (the default), none saved, or
#                              fixture-fleet-moved saved for https://aurora-old.example.test, so the
#                              fleet shows Address changed; the fixture's log (CAPTURE_KEEP_LOG=1)
#                              fingerprints each request's token
#   CAPTURE_MOVE_UNCONFIRMED=1  a committed move lists its sub-issues as not confirmed, as a NETT move can
#   CAPTURE_UPLOAD_SCENARIO=<unknown|absent>  the first issue opened shows an upload NETT left unresolved
#   CAPTURE_AGENTSVIEW_CONFIG=path  copy synthetic AgentsView settings into the capture home
#   CAPTURE_KEEP_LOG=1         copy the app's logs into <out-dir>
#   CAPTURE_FEATURES=<list>    comma-separated Cargo features added to the build, such as
#                              space-lab,component-gallery; built in, they start off until
#                              CAPTURE_CONFIG turns them on
# Linux uses the native executable, a private Xvfb display and a private
# D-Bus session, including on Wayland desktops. A Vulkan driver is
# required; Mesa lavapipe supports headless machines without a GPU.
# A web Space's page shows as a snapshot drawn over its native view, and
# click: and move: steps on it reach the page (spaces/web/src/mirror.rs).
set -euo pipefail

root="${SUBSPACE_RUN_APP_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}"
out="${1:?usage: scripts/capture.sh <out-dir> [steps]}"
steps="${2:-wait:5000;shot:main}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
cd "$root"
platform="$(uname -s)"
case "$platform" in
    Darwin | Linux) ;;
    *) echo "capture supports macOS and Linux, not $platform" >&2; exit 2 ;;
esac
case "${CAPTURE_UPLOAD_SCENARIO:-}" in
    '' | unknown | absent) ;;
    *) echo "CAPTURE_UPLOAD_SCENARIO must be unknown or absent" >&2; exit 2 ;;
esac
if [ -n "${CAPTURE_FIRST_RUN:-}" ]; then
    for option in CAPTURE_THEME CAPTURE_STATE CAPTURE_CONFIG CAPTURE_IRC_CONFIG CAPTURE_FLEET_API; do
        if [ -n "${!option:-}" ]; then
            echo "CAPTURE_FIRST_RUN starts with no state or config file, so it cannot take $option" >&2
            exit 2
        fi
    done
fi
case "${CAPTURE_FLEET_TOKEN:-saved}" in
    saved | none | moved) ;;
    *) echo "CAPTURE_FLEET_TOKEN must be saved, none or moved" >&2; exit 2 ;;
esac
case "${CAPTURE_FLEET_ENGINEER:-omitted}" in
    omitted | healthy | canary | halted | deferred) ;;
    *) echo "CAPTURE_FLEET_ENGINEER must be omitted, healthy, canary, halted or deferred" >&2; exit 2 ;;
esac
if [[ -n "${CAPTURE_FLEET_ENGINEER:-}" && -z "${CAPTURE_FLEET_API:-}" ]]; then
    echo "CAPTURE_FLEET_ENGINEER requires CAPTURE_FLEET_API=1." >&2
    exit 2
fi
if [[ -n "${CAPTURE_FLEET_REFUSE_DIFF_PAGES:-}" && -z "${CAPTURE_FLEET_API:-}" ]]; then
    echo "CAPTURE_FLEET_REFUSE_DIFF_PAGES requires CAPTURE_FLEET_API=1." >&2
    exit 2
fi
if [[ "$platform" = Linux ]]; then
    for helper in dbus-run-session dbus-daemon xvfb-run Xvfb xauth; do
        type -P "$helper" >/dev/null || {
            echo "Linux capture needs $helper (install dbus-daemon, xvfb and xauth on Ubuntu)." >&2
            exit 2
        }
    done
fi
# The options of the Subspace API fixture. shared_args are for the sample data's server too.
shared_args=(--port 0)
api_args=(--access-jwt fixture-access)
base_api_args=${#api_args[@]}
if [ -n "${CAPTURE_NO_UPDATES_STREAM:-}" ]; then api_args+=(--no-updates-stream); fi
if [ -n "${CAPTURE_NO_EVIDENCE:-}" ]; then api_args+=(--no-evidence); fi
if [ -n "${CAPTURE_CHANGE_AFTER:-}" ]; then api_args+=(--change-after "$CAPTURE_CHANGE_AFTER"); fi
if [ -n "${CAPTURE_DECISION_SCENARIO:-}" ]; then api_args+=(--decision-scenario "$CAPTURE_DECISION_SCENARIO"); fi
if [ -n "${CAPTURE_IRC_CREDENTIAL:-}" ]; then api_args+=(--irc-credential); fi
if [ -n "${CAPTURE_HEADSCALE_SETTINGS:-}" ]; then api_args+=(--headscale-settings); fi
if [ -n "${CAPTURE_PHONE_PAIRING:-}" ]; then
    api_args+=(--headscale-settings --phone-pairing "$CAPTURE_PHONE_PAIRING")
fi
if [ -n "${CAPTURE_FLEET_CHECKOUT:-}" ]; then api_args+=(--fleet-checkout); fi
if [ -n "${CAPTURE_MEMBER_MANAGEMENT:-}" ]; then api_args+=(--member-management); fi
if [ -n "${CAPTURE_INITIATIVE_SETTINGS:-}" ]; then api_args+=(--initiative-settings); fi
if [ -n "${CAPTURE_NO_MEMBERSHIPS:-}" ]; then api_args+=(--no-memberships); fi
if [ -n "${CAPTURE_DIRECT_PROJECT_ROLE:-}" ]; then api_args+=(--direct-project-role "$CAPTURE_DIRECT_PROJECT_ROLE"); fi
if [ -n "${CAPTURE_INITIATIVES_DELAY:-}" ]; then
    api_args+=(--initiatives-delay "$CAPTURE_INITIATIVES_DELAY")
fi
if [ -n "${CAPTURE_FLEET:-}" ]; then api_args+=(--fleet); fi
if [ -n "${CAPTURE_CHANNEL_STATUS:-}" ]; then api_args+=(--channel-status); fi
if [ -n "${CAPTURE_SHARED_FLEETS:-}" ]; then api_args+=(--shared-fleets); fi
if [ -n "${CAPTURE_SECONDARY_FLEET_IRC_PORT:-}" ]; then
    api_args+=(--secondary-fleet-irc-port "$CAPTURE_SECONDARY_FLEET_IRC_PORT")
fi
if [ -n "${CAPTURE_MANAGED_IRC:-}" ]; then
    api_args+=(--managed-irc "$CAPTURE_MANAGED_IRC" --fleet --irc-credential)
fi
if [ -n "${CAPTURE_SAMPLE_DATA:-}" ]; then
    refused="${api_args[*]:$base_api_args}"
    # The Subspace API fixture reads this one itself.
    if [ -n "${CAPTURE_RELATIONS_UNAVAILABLE:-}" ]; then refused+=" CAPTURE_RELATIONS_UNAVAILABLE"; fi
    case "${CAPTURE_CREW_DETAIL_MODE:-}" in
        # Scripted for the aurora fleet.
        over-cap | checkout-update) refused+=" CAPTURE_CREW_DETAIL_MODE=$CAPTURE_CREW_DETAIL_MODE" ;;
    esac
    if [ -n "$refused" ]; then
        echo "CAPTURE_SAMPLE_DATA shows other data than the fixtures' own, so it cannot take: ${refused# }" >&2
        exit 2
    fi
    # mise gives Node to the web app's project, not to this one.
    web="$root/../subspace-web"
    if [ ! -d "$web/node_modules" ] || ! (cd "$web" && mise exec -- node --version >/dev/null); then
        echo "CAPTURE_SAMPLE_DATA needs the web app's Node and packages: run mise install and mise run deps in subspace-web." >&2
        exit 2
    fi
fi

# shellcheck source-path=SCRIPTDIR/..
# shellcheck source=scripts/product.sh
source "$root/scripts/product.sh"
load_product
features=(--features capture)
# The debug-only terminal needs Zig, which the terminal mise environment
# (`make capture` sets MISE_ENV=terminal) provides.
if command -v zig >/dev/null 2>&1; then
    features+=(--features terminal)
fi
if [[ -n "${CAPTURE_FEATURES:-}" ]]; then
    features+=(--features "$CAPTURE_FEATURES")
fi
cargo build --locked -p "$binary_name" "${features[@]}"

fixture="$(mktemp -d "${TMPDIR:-/tmp}/subspace-capture.XXXXXX")"
servers=()
cleanup() {
    if [ -n "${servers[0]:-}" ]; then kill "${servers[@]}" 2>/dev/null || true; fi
    rm -rf "$fixture"
}
trap cleanup EXIT
(umask 077; printf '%s\n' fixture-access >"$fixture/access-jwt")

home="$fixture/home"
if [[ "$platform" = Darwin ]]; then
    state_dir="$home/Library/Application Support/subspace"
    config_dir="$state_dir"
else
    state_dir="$home/.local/state/subspace"
    config_dir="$home/.config/subspace"
fi
mkdir -p "$state_dir" "$config_dir" "$fixture/gh" "$fixture/bin" "$home/.config" "$home/.local/share" "$home/.local/state" "$home/.cache"
# A terminal session's default prompt names the real user and host; the
# fixture shells say octo-dev@fixture instead.
printf '%s\n' "PROMPT='octo-dev@fixture %1~ %# '" >"$home/.zshrc"
printf '%s\n' "PS1='octo-dev@fixture \\W \\$ '" >"$home/.bashrc"

# The loopback address a fixture server reports in its log.
server_address() {
    local address=""
    for _ in $(seq 100); do
        address="$(grep -o -m1 'http://127\.0\.0\.1:[0-9]*' "$1" || true)"
        if [ -n "$address" ]; then break; fi
        sleep 0.1
    done
    test -n "$address" || { echo "fixture server did not start:" >&2; cat "$1" >&2; return 1; }
    printf '%s\n' "$address"
}
if [[ "${CAPTURE_CHANNEL_STATUS:-0}" == 1 ]]; then
    export CAPTURE_OVERLAY_MERGED="$fixture/overlay-merged"
fi
# The GitHub and Fleet API fixtures tell the sample data's story too.
story_args=()
if [ -n "${CAPTURE_SAMPLE_DATA:-}" ]; then story_args=(--sample-data); fi
python3 -u "$root/scripts/github_test_server.py" --port 0 --runs-delay "${CAPTURE_RUNS_DELAY:-0}" \
    --item-delay "${CAPTURE_ITEM_DELAY:-0}" ${story_args[@]+"${story_args[@]}"} \
    >"$fixture/github.log" 2>&1 &
servers+=("$!")
if [ -n "${CAPTURE_MANAGED_IRC:-}" ]; then
    CAPTURE_FLEET_IRC_PORT="$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
fi
if [ -n "${CAPTURE_FLEET_IRC_PORT:-}" ]; then shared_args+=(--fleet-irc-port "$CAPTURE_FLEET_IRC_PORT"); fi
fleet_api=""
if [ -n "${CAPTURE_FLEET_API:-}" ]; then
    fleet_args=(--port 0 --token fixture-fleet --log-requests ${story_args[@]+"${story_args[@]}"})
    if [ -n "${CAPTURE_FLEET_TICK:-}" ]; then fleet_args+=(--tick "$CAPTURE_FLEET_TICK"); fi
    if [ -n "${CAPTURE_FLEET_STALE:-}" ]; then fleet_args+=(--stale-overview); fi
    if [ -n "${CAPTURE_CREW_DETAIL_MODE:-}" ]; then fleet_args+=(--crew-detail-mode "$CAPTURE_CREW_DETAIL_MODE"); fi
    if [ -n "${CAPTURE_FLEET_ENGINEER:-}" ]; then fleet_args+=(--engineer "$CAPTURE_FLEET_ENGINEER"); fi
    if [ -n "${CAPTURE_FLEET_REFUSE_DIFF_PAGES:-}" ]; then
        fleet_args+=(--tick 0 --refuse-diff-pages)
    fi
    python3 -u "$root/scripts/fleet_api_test_server.py" "${fleet_args[@]}" \
        >"$fixture/fleet-api.log" 2>&1 &
    servers+=("$!")
    fleet_api="$(server_address "$fixture/fleet-api.log")"
    # The Subspace API's aurora fleet, or the sample data's Example fleet, records this address.
    shared_args+=(--fleet-api-url "$fleet_api")
fi
if [ -n "${CAPTURE_SAMPLE_DATA:-}" ]; then
    (cd "$web" && exec mise exec -- node scripts/serve-mock-api.ts "${shared_args[@]}") \
        >"$fixture/subspace-api.log" 2>&1 &
else
    python3 -u "$root/scripts/subspace_api_test_server.py" "${shared_args[@]}" "${api_args[@]}" \
        >"$fixture/subspace-api.log" 2>&1 &
fi
servers+=("$!")
github="$(server_address "$fixture/github.log")"
subspace_api="$(server_address "$fixture/subspace-api.log")"
if [ -n "${CAPTURE_MANAGED_IRC:-}" ]; then
    "$root/scripts/capture-managed-irc.sh" "$fixture" "$subspace_api" "$CAPTURE_FLEET_IRC_PORT" \
        >"$fixture/ergo.log" 2>&1 &
    servers+=("$!")
    for _ in $(seq 100); do
        if (exec 3<>"/dev/tcp/127.0.0.1/$CAPTURE_FLEET_IRC_PORT") 2>/dev/null; then break; fi
        sleep 0.1
    done
    if ! (exec 3<>"/dev/tcp/127.0.0.1/$CAPTURE_FLEET_IRC_PORT") 2>/dev/null; then
        cat "$fixture/ergo.log" >&2
        echo 'capture: managed IRC did not start' >&2
        exit 1
    fi
fi

if [ -z "${CAPTURE_NO_GH:-}" ]; then
    cat >"$fixture/gh/hosts.yml" <<'EOF'
github.com:
    users:
        octo-dev:
        octo-dev_acme:
    git_protocol: https
    user: octo-dev
EOF
fi
cat >"$fixture/bin/gh" <<'EOF'
#!/bin/sh
# Fixture gh: `gh auth token ... --user <login>` prints fixture-<login>.
[ "$1 $2" = "auth token" ] || exit 1
user=octo-dev
while [ $# -gt 0 ]; do
    [ "$1" = "--user" ] && user=$2
    shift
done
case "$user" in
    octo-dev|octo-dev_acme) echo "fixture-$user" ;;
    *) exit 1 ;;
esac
EOF
chmod 755 "$fixture/bin/gh"
if [ -n "${CAPTURE_SAMPLE_DATA:-}" ]; then
    # Ada is the person the sample data signs in as.
    for file in "$fixture/bin/gh" "$fixture/gh/hosts.yml"; do
        if [ -f "$file" ]; then perl -pi -e 's/octo-dev_acme/ada_work/g; s/octo-dev/ada/g' "$file"; fi
    done
fi

if [ -n "${CAPTURE_AGENTSVIEW_CONFIG:-}" ]; then
    mkdir -m 700 "$config_dir/agentsview"
    install -m 600 "$CAPTURE_AGENTSVIEW_CONFIG" "$config_dir/agentsview/config.json"
fi

if [ -n "${CAPTURE_FLEET_SITES:-}" ]; then
    install -m 600 "$CAPTURE_FLEET_SITES" "$config_dir/fleet-sites.json"
fi

# A first run has neither file: the app records a new install's theme.
if [ -z "${CAPTURE_FIRST_RUN:-}" ]; then
python3 - "$state_dir" "$config_dir" "${CAPTURE_THEME:-}" "${CAPTURE_STATE:-}" "${CAPTURE_CONFIG:-}" "$fleet_api" \
    "${CAPTURE_FLEET_TOKEN:-saved}" "$platform" "${CAPTURE_SAMPLE_DATA:-}" <<'EOF'
import json, os, sys
state_dir, config_dir, theme, state_extra, config_extra, fleet_api, fleet_token, platform, sample = sys.argv[1:]
state = {"appearance.theme": theme} if theme else {}
state.update(json.loads(state_extra or "{}"))
config = {"repos": ["marsh/portal", "marsh/tracker"] if sample else ["acme/web", "acme/api", "acme/design-system"]}
# The fleet the Fleet API fixture serves: the sample data's Example fleet, or aurora.
fleet_id = "00000000-0000-4000-8000-000000000040" if sample else "aurora"
boards = {}
if fleet_api and platform == "Darwin":
    # Only macOS capture installs the built-in Fleet Console at start. On
    # Linux a source-less entry would make the whole Settings file invalid.
    boards["fleet-console"] = {"settings": {"endpoint": fleet_api}, "secrets": {"token": "fixture-fleet"}}
extra = json.loads(config_extra or "{}")
# CAPTURE_CONFIG's web Spaces join these by ID; its own fleet-console entry replaces the one above.
boards.update(extra.pop("webBoards", None) or {})
config.update(extra)
if boards:
    config["webBoards"] = boards
files = [(state_dir, "state.json", state), (config_dir, "config.json", config)]
# That fleet's token in Settings > Fleets, as a debug build keeps it
# beside state.json: saved for the Fleet API fixture's address, or with
# CAPTURE_FLEET_TOKEN=moved another token saved for an address the fleet
# had before, which must never reach the fixture.
saved = {"saved": (fleet_api, "fixture-fleet"),
         "moved": ("https://aurora-old.example.test", "fixture-fleet-moved")}.get(fleet_token)
if fleet_api and saved:
    token = json.dumps({"v": 1, "endpoint": saved[0], "token": saved[1]})
    files.append((state_dir, "fleet-api-tokens.json", {f"fleet-api:{fleet_id}": token}))
for directory, name, value in files:
    path = os.path.join(directory, name)
    with open(path, "w") as file:
        json.dump(value, file)
    os.chmod(path, 0o600)
EOF
fi
if [ -n "${CAPTURE_IRC_CONFIG:-}" ]; then
    mkdir -m 700 "$config_dir/irc"
    install -m 600 "$CAPTURE_IRC_CONFIG" "$config_dir/irc/config.json"
fi
if [ -n "${CAPTURE_TSX_PACKAGE:-}" ]; then
    # The store keeps each app as <app id>.nshpkg and refuses any other
    # name. A package starts with NSHP, a format and flags, then the JSON
    # header's length as a little-endian u32 and the header itself; the app
    # ID is read from that header alone. The app verifies the package, so a
    # wrong ID is refused, not trusted.
    # nsh refuses a header over 16 MiB; the header must fit in the file.
    tsx_size="$(wc -c <"$CAPTURE_TSX_PACKAGE" | tr -d ' ')"
    if [ "$tsx_size" -lt 12 ]; then
        echo "capture: $CAPTURE_TSX_PACKAGE is truncated: no package prefix" >&2
        exit 1
    fi
    if [ "$(head -c 4 "$CAPTURE_TSX_PACKAGE")" != NSHP ]; then
        echo "capture: $CAPTURE_TSX_PACKAGE is not an nsh package" >&2
        exit 1
    fi
    read -r b0 b1 b2 b3 < <(od -An -t u1 -j 8 -N 4 "$CAPTURE_TSX_PACKAGE")
    tsx_header_len=$((b0 + (b1 << 8) + (b2 << 16) + (b3 << 24)))
    if [ "$tsx_header_len" -gt $((16 << 20)) ]; then
        echo "capture: $CAPTURE_TSX_PACKAGE has an oversized header ($tsx_header_len bytes; nsh allows 16 MiB)" >&2
        exit 1
    fi
    if [ $((12 + tsx_header_len)) -gt "$tsx_size" ]; then
        echo "capture: $CAPTURE_TSX_PACKAGE is truncated: its header runs past the end" >&2
        exit 1
    fi
    tsx_app_id="$(tail -c +13 "$CAPTURE_TSX_PACKAGE" | head -c "$tsx_header_len" |
        jq -er '.app.id | strings' 2>/dev/null || true)"
    if ! [[ "$tsx_app_id" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
        echo "capture: $CAPTURE_TSX_PACKAGE names no valid app ID" >&2
        exit 1
    fi
    mkdir -p "$config_dir/tsx/packages"
    install -m 600 "$CAPTURE_TSX_PACKAGE" "$config_dir/tsx/packages/$tsx_app_id.nshpkg"
    if [ -n "${CAPTURE_TSX_KEY:-}" ]; then
        jq -n --arg app "$tsx_app_id" --arg key "$CAPTURE_TSX_KEY" '{($app): [$key, "capture"]}' \
            >"$config_dir/tsx/installs.json"
    fi
fi

app_env=(
    "HOME=$home" "XDG_CONFIG_HOME=$home/.config" "XDG_DATA_HOME=$home/.local/share"
    "XDG_STATE_HOME=$home/.local/state" "XDG_CACHE_HOME=$home/.cache"
    "GH_CONFIG_DIR=$fixture/gh" GH_TOKEN= GITHUB_TOKEN=
    "PATH=$fixture/bin:/usr/bin:/bin:/usr/sbin:/sbin" SUBSPACE_GUI_LOGIN_PATH=0
    "SUBSPACE_GITHUB_API_URL=$github" "SUBSPACE_GITHUB_OAUTH_URL=$github" SUBSPACE_IDENTITY_PROVIDER=
    "SUBSPACE_CAPTURE_DIR=$out" "SUBSPACE_CAPTURE_STEPS=$steps"
)
if [ -n "${CAPTURE_API_UNREACHABLE:-}" ]; then
    # Port 9 (discard) on loopback, where no capture server listens.
    subspace_api="http://127.0.0.1:9"
fi
if [ -z "${CAPTURE_NO_API:-}" ] && [ -z "${CAPTURE_STARTUP_FAILURE:-}" ]; then
    app_env+=("SUBSPACE_API_URL=$subspace_api/api" "SUBSPACE_API_ACCESS_JWT_FILE=$fixture/access-jwt")
fi
if [ -n "${CAPTURE_STARTUP_FAILURE:-}" ]; then
    app_env+=("SUBSPACE_CAPTURE_STARTUP_FAILURE=1" "SUBSPACE_DESKTOP_DIR=$config_dir" "SUBSPACE_IDENTITY_PROVIDER=pairing")
    transport=embedded
    if [ "$CAPTURE_STARTUP_FAILURE" = system ]; then transport=system; fi
    (umask 077; jq -n --arg transport "$transport" \
        '{api_url:"https://api.example.test", pairing_transport:$transport}' \
        >"$config_dir/connection.json")
    if [ "$CAPTURE_STARTUP_FAILURE" = headscale-error ]; then
        (umask 077; printf '%s\n' '{}' >"$config_dir/embedded-network.json")
    fi
fi
if [ -n "${CAPTURE_MOVE_UNCONFIRMED:-}" ]; then app_env+=(SUBSPACE_CAPTURE_MOVE_UNCONFIRMED=1); fi
if [ -n "${CAPTURE_HEADSCALE_SETTINGS:-}${CAPTURE_PHONE_PAIRING:-}" ]; then
    mkdir -p "$fixture/paired-profile"
    if [ -n "${CAPTURE_PHONE_PAIRING:-}" ]; then
        jq -n --rawfile api_ca_pem "$root/clients/subspace-api/tests/private-root.pem" \
            '{control_url:"https://headscale.example.test",api_ca_pem:$api_ca_pem}' \
            >"$fixture/paired-profile/embedded-network.json"
    else
        printf '%s\n' '{"control_url":"https://headscale.example.test"}' >"$fixture/paired-profile/embedded-network.json"
    fi
    app_env+=("SUBSPACE_CAPTURE_HEADSCALE_PROFILE=$fixture/paired-profile")
fi
if [ -n "${CAPTURE_UPLOAD_SCENARIO:-}" ]; then
    app_env+=("SUBSPACE_CAPTURE_UPLOAD_SCENARIO=$CAPTURE_UPLOAD_SCENARIO")
fi
status=0
if [[ "$platform" = Darwin ]]; then
    app="$fixture/$display_name Capture.app"
    create_bundle "$target_dir/debug/$binary_name" "$app" "$bundle_id.capture" "$display_name Capture"
    open_args=(-g -n -W)
    for value in "${app_env[@]}"; do open_args+=(--env "$value"); done
    env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin "$(command -v open)" "${open_args[@]}" \
        --stderr "$fixture/stderr.log" "$app" || status=$?
else
    # Resolve only the required helpers into the isolated PATH, including
    # installations outside the system directories. Do not inherit caller PATH.
    mkdir -m 700 "$fixture/runtime"
    for helper in Xvfb xauth dbus-daemon; do
        helper_path="$(type -P "$helper")"
        helper_path="$(cd "$(dirname "$helper_path")" && pwd)/$(basename "$helper_path")"
        ln -s "$helper_path" "$fixture/bin/$helper"
    done
    # A private display keeps window pixel readback isolated from the desktop,
    # including when the caller uses Wayland. Never inherit session sockets.
    launch=("$(type -P xvfb-run)" --auto-servernum --auth-file "$fixture/Xauthority"
        --server-args='-screen 0 1600x1000x24 -nolisten tcp'
        "$(type -P dbus-run-session)" -- "$target_dir/debug/$binary_name")
    app_env+=(LC_ALL=C.UTF-8 "XDG_RUNTIME_DIR=$fixture/runtime")
    env -i "${app_env[@]}" "${launch[@]}" >"$fixture/stderr.log" 2>&1 || status=$?
fi
grep -E 'captured|capture failed' "$fixture/stderr.log" || tail -5 "$fixture/stderr.log"
if [ -n "${CAPTURE_KEEP_LOG:-}" ]; then
    cp "$fixture/stderr.log" "$fixture/github.log" "$fixture/subspace-api.log" "$out/"
    if [ -n "$fleet_api" ]; then cp "$fixture/fleet-api.log" "$out/"; fi
    if [ -n "${CAPTURE_MANAGED_IRC:-}" ]; then cp "$fixture/ergo.log" "$out/"; fi
    find "$home" -name '*.log' -exec cp {} "$out/" \;
fi
if [[ "$status" -ne 0 ]] || grep -q 'capture failed:' "$fixture/stderr.log" || ! grep -q '^captured ' "$fixture/stderr.log"; then
    echo 'capture failed; use CAPTURE_KEEP_LOG=1 to retain diagnostic logs' >&2
    exit 1
fi
