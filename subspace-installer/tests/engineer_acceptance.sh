#!/usr/bin/env bash
# Chief Engineer acceptance on a disposable fleet VM (installer README, "Chief Engineer acceptance").
# Run as root. Evidence goes to /root/engineer-acceptance/<timestamp>/, redacted, and its path is printed.
#
#   engineer_acceptance.sh break-gateway  --yes [--minutes N] [--keep NAME]...
#   engineer_acceptance.sh after-reboot   --yes [--minutes N] [--keep NAME]...   (after the operator reboots)
#   engineer_acceptance.sh reinstall      --yes [--keep NAME]...
#   engineer_acceptance.sh queued-report  --yes [--minutes N] [--keep NAME]...
#   engineer_acceptance.sh inventory      [--keep NAME]...
#
# Every subcommand but inventory changes the VM: it needs --yes and the marker file /etc/subspace-disposable.
# --keep names a fixture account or officer that may stay in the evidence; every other one is replaced.
set -euo pipefail

ETC=${ENGINEER_ACCEPTANCE_ETC:-/etc/subspace-fleet}
APP=${ENGINEER_ACCEPTANCE_APP:-/opt/subspace-fleet}
INSTALLER=${ENGINEER_ACCEPTANCE_INSTALLER:-/opt/subspace/bootstrap/subspace-installer/install.sh}
MARKER=${ENGINEER_ACCEPTANCE_MARKER:-/etc/subspace-disposable}
OUT_ROOT=${ENGINEER_ACCEPTANCE_OUT:-/root/engineer-acceptance}
POLL=${ENGINEER_ACCEPTANCE_POLL:-15}
SUDOERS=${ENGINEER_ACCEPTANCE_SUDOERS:-/etc/sudoers.d/ss-fleet-engineer}
ENGINEER=ss-fleet-engineer
SERVICE=subspace-fleet-engineer.service
GATEWAY=subspace-fleet-gateway.service
NFT_TABLE=engineer_acceptance

usage() { sed -n '2,12s/^# \{0,1\}//p' "$0"; exit 2; }
die() { printf 'engineer-acceptance: %s\n' "$*" >&2; exit 1; }

[[ $# -ge 1 ]] || usage
scenario=$1
shift
yes=false minutes=20 keep=()
while [[ $# -gt 0 ]]; do
    case $1 in
        --yes) yes=true ;;
        --minutes) [[ ${2:-} =~ ^[0-9]+$ ]] || usage; minutes=$2; shift ;;
        --keep) [[ -n ${2:-} ]] || usage; keep+=("$2"); shift ;;
        *) usage ;;
    esac
    shift
done
case $scenario in break-gateway|after-reboot|reinstall|queued-report|inventory) ;; *) usage ;; esac
[[ $(id -u) == 0 ]] || die "run as root on the fleet VM"
if [[ $scenario != inventory ]]; then
    [[ -e $MARKER ]] || die "$MARKER is missing: refusing to change a VM not marked disposable"
    $yes || die "$scenario changes the VM: pass --yes"
fi

mkdir -p "$OUT_ROOT"
out=$(mktemp -d "$OUT_ROOT/$(date -u +%Y%m%dT%H%M%SZ)-$scenario.XXXX")  # mode 0700
outcome=incomplete
nft_added=false

log() { printf '%s %s\n' "$(date -u +%H:%M:%SZ)" "$*" | tee -a "$out/log.txt"; }

# record NAME COMMAND...: run a command, keeping the command line, its output, exit status and duration.
record() {
    local name=$1 start status=0
    shift
    start=$(date +%s)
    "$@" >"$out/$name.out" 2>&1 || status=$?
    printf '%s\t%s\texit %s\t%ss\n' "$name" "$*" "$status" "$(($(date +%s) - start))" >>"$out/commands.tsv"
    return "$status"
}

json() {  # json FILE EXPRESSION: a value from a root-only JSON file, or nothing
    python3 -c 'import json, sys
try:
    value = eval(sys.argv[2], {}, {"c": json.load(open(sys.argv[1]))})
except Exception:
    value = None
print("" if value is None else value)' "$1" "$2"
}

db() {  # db SQL [ARGS...]: rows from the Engineer's state, read-only, one JSON array per line
    python3 - "$(json "$ETC/engineer.json" 'c["stateDir"]')/engineer.sqlite3" "$@" <<'PY'
import json, sqlite3, sys
db = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
for row in db.execute(sys.argv[2], sys.argv[3:]):
    print(json.dumps(row))
PY
}

unit_state() {
    systemctl show --property=LoadState,ActiveState,SubState,UnitFileState,NRestarts,ActiveEnterTimestampMonotonic \
        -- "$1" | tr '\n' ' '
}

dashboard_ok() {
    local data
    data=$(json "$ETC/stargate.json" 'c["dataDirectory"]')
    [[ -n $data ]] && [[ $(curl -q --silent --max-time 5 --output /dev/null --write-out '%{http_code}' \
        --unix-socket "$data/dashboard.sock" http://stargate/api/fleet) == 200 ]]
}

officer_ok() {  # a real request as the rear admiral when the API is hosted, else the Engineer's own probe
    local officer
    officer=$(json "$ETC/fleet.json" 'c["rearAdmiral"]["id"]')
    if [[ $(json "$ETC/fleet.json" 'c.get("api", {}).get("enrolment")') == True ]]; then
        runuser -u "ss-$officer" -- "$APP/bin/subspace-request" /api/v1/me >/dev/null
    else
        [[ $(db "SELECT value FROM status WHERE key='lastPass'" 2>/dev/null | python3 -c \
            'import json, sys; print(json.loads(json.load(sys.stdin)[0])["checks"].get("officer request"))' \
            2>/dev/null) == True ]]
    fi
}

# wait_for DESCRIPTION CHECK...: poll the check until it passes or --minutes run out, logging the time taken.
wait_for() {
    local description=$1 start deadline
    shift
    start=$(date +%s)
    deadline=$((start + minutes * 60))
    log "waiting up to $minutes min: $description"
    until "$@"; do
        (($(date +%s) < deadline)) || { log "timed out: $description"; return 1; }
        sleep "$POLL"
    done
    log "passed after $(($(date +%s) - start))s: $description"
}

gateway_restored() {
    systemctl is-active --quiet -- "$GATEWAY" && dashboard_ok && officer_ok &&
        [[ -n $(db "SELECT id FROM runs WHERE started>=? AND target LIKE ? AND outcome='restored'" \
            "$t0" "%$GATEWAY") ]]
}

engineer_record() {  # the Engineer's runs and reports since t0, and its status
    db "SELECT * FROM runs WHERE started>=? ORDER BY id" "$t0" >"$out/engineer-runs.jsonl" || true
    db "SELECT reports.* FROM reports JOIN runs ON runs.id=reports.run WHERE started>=? ORDER BY run" "$t0" \
        >"$out/engineer-reports.jsonl" || true
    record engineer-status runuser -u "$ENGINEER" -- python3 "$APP/lib/engineer.py" status \
        --config "$ETC/engineer.json" || true
    log "engineer: $(unit_state "$SERVICE")"
}

break_gateway() {
    local settings=$ETC/stargate.json
    t0=$(date +%s)
    log "gateway before: $(unit_state "$GATEWAY")"
    record settings-before stat -c '%a %U:%G' -- "$settings"
    # The JSON stays valid, so Stargate's config check passes, but the gateway can no longer read it.
    record break-settings chmod 0600 -- "$settings"
    record stop-gateway systemctl stop -- "$GATEWAY"
    log "gateway broken and stopped; no operator action until the Engineer restores it"
    wait_for "the Engineer restores the gateway, its dashboard socket and an officer request" gateway_restored
    record settings-after stat -c '%a %U:%G' -- "$settings"
    cmp -s "$out/settings-before.out" "$out/settings-after.out" || { log "settings mode not restored"; return 1; }
    log "gateway after: $(unit_state "$GATEWAY")"
    engineer_record
}

after_reboot() {
    local started first='' session at
    record boot-engineer systemctl show --property=ActiveState,UnitFileState,ActiveEnterTimestampMonotonic \
        -- "$SERVICE"
    grep -qx 'ActiveState=active' "$out/boot-engineer.out" || { log "Engineer not active after boot"; return 1; }
    grep -qx 'UnitFileState=enabled' "$out/boot-engineer.out" || { log "Engineer not enabled at boot"; return 1; }
    started=$(sed -n 's/^ActiveEnterTimestampMonotonic=//p' "$out/boot-engineer.out")
    record sessions loginctl list-sessions --no-legend || true
    while read -r session _; do
        at=$(loginctl show-session --property=TimestampMonotonic --value -- "$session")
        [[ -z $first || $at -lt $first ]] && first=$at
    done <"$out/sessions.out"
    if [[ ${started:-0} -le 0 || ( -n $first && $started -ge $first ) ]]; then
        log "Engineer did not start before the first login (started ${started:-?}, first login ${first:-none})"
        return 1
    fi
    log "Engineer started at boot (monotonic ${started}us, first login ${first:-none})"
    break_gateway
}

snapshot() {  # snapshot PHASE: accounts, units, groups, sudo rights, the sudoers rule and the state row counts
    local phase=$1 account index=0
    mkdir -p "$out/$phase/sudo"
    getent passwd | cut -d: -f1 | sort >"$out/$phase/users"
    systemctl list-unit-files --no-legend --no-pager 'subspace-fleet-*' | awk '{print $1}' | sort >"$out/$phase/units"
    getent group | sort >"$out/$phase/groups"
    # One numbered file per fleet account, so no account name reaches a file name.
    while read -r account; do
        index=$((index + 1))
        # shellcheck disable=SC2024  # root reads the rights and writes the evidence itself
        sudo -n -l -U "$account" >"$out/$phase/sudo/$index" 2>&1 || true
    done < <(grep '^ss-' "$out/$phase/users")
    sha256sum -- "$SUDOERS" | cut -d' ' -f1 >"$out/$phase/sudoers"
    for table in runs retry reports status; do
        printf '%s %s\n' "$table" "$(db "SELECT COUNT(*) FROM $table" | tr -d '[]')"
    done >"$out/$phase/rows"
}

reinstall() {
    local failed=0 table before after
    snapshot before
    record installer "$INSTALLER" upgrade --config "$ETC/fleet.json" || { log "the installer failed"; return 1; }
    snapshot after
    for list in users units; do
        [[ -z $(uniq -d "$out/after/$list") ]] || { log "duplicate $list after reinstall"; failed=1; }
        diff -u "$out/before/$list" "$out/after/$list" >"$out/$list.diff" || { log "$list changed"; failed=1; }
    done
    [[ $(grep -cx "$ENGINEER" "$out/after/users") == 1 ]] || { log "not exactly one $ENGINEER"; failed=1; }
    diff -u "$out/before/groups" "$out/after/groups" >"$out/groups.diff" || { log "group membership changed"; failed=1; }
    diff -ru "$out/before/sudo" "$out/after/sudo" >"$out/sudo.diff" || { log "an account's sudo changed"; failed=1; }
    cmp -s "$out/before/sudoers" "$out/after/sudoers" || { log "sudoers drop-in changed"; failed=1; }
    while read -r table before; do
        after=$(awk -v t="$table" '$1 == t {print $2}' "$out/after/rows")
        [[ ${after:-0} -ge $before ]] || { log "$table rows shrank: $before -> ${after:-0}"; failed=1; }
    done <"$out/before/rows"
    log "reinstall checks: $([[ $failed == 0 ]] && echo passed || echo failed)"
    return "$failed"
}

unblock() {
    if $nft_added; then
        nft delete table inet "$NFT_TABLE" && nft_added=false
        log "IRC egress unblocked"
    fi
}

queued_run() {
    run=$(db "SELECT reports.run FROM reports JOIN runs ON runs.id=reports.run WHERE started>=? AND state='queued' \
        ORDER BY run LIMIT 1" "$t0" | tr -d '[]')
    [[ -n $run ]]
}

report_sent() { [[ $(db "SELECT state FROM reports WHERE run=?" "$run") == '["sent"]' ]]; }

queued_report() {
    local port copies
    port=$(json "$ETC/engineer.json" 'c["irc"]["port"]')
    [[ $port =~ ^[0-9]+$ ]] || { log "no IRC port in engineer.json"; return 1; }
    t0=$(date +%s)
    record nft-table nft add table inet "$NFT_TABLE"
    nft_added=true
    record nft-chain nft add chain inet "$NFT_TABLE" out '{ type filter hook output priority 0 ; }'
    record nft-rule nft add rule inet "$NFT_TABLE" out meta skuid "$ENGINEER" tcp dport "$port" reject
    log "IRC egress blocked for $ENGINEER"
    record stop-gateway systemctl stop -- "$GATEWAY"
    wait_for "a repair report is queued while IRC is unreachable" queued_run
    unblock
    wait_for "report $run is sent once IRC is back" report_sent
    # Reports carry no IRC idempotency key: one row per run, sent, and none left uncertain, means one message.
    copies=$(db "SELECT COUNT(*) FROM reports WHERE run=?" "$run" | tr -d '[]')
    [[ $copies == 1 ]] || { log "report $run has $copies rows"; return 1; }
    [[ -z $(db "SELECT run FROM reports WHERE run>=? AND state='uncertain'" "$run") ]] ||
        { log "a report is uncertain: it may have been sent twice"; return 1; }
    log "report $run queued, then sent exactly once (from the Engineer's report state)"
    engineer_record
}

inventory() {
    local script=$APP/lib/engineer_inventory.py
    [[ -f $script ]] || { log "engineer_inventory.py is not installed; skipped"; return 0; }
    record inventory runuser -u "$ENGINEER" -- python3 "$script" --config "$ETC/engineer.json"
    mv -- "$out/inventory.out" "$out/inventory.json"
    log "inventory saved"
}

redact() {  # replace hostnames, addresses, secrets and every account or officer name not kept
    local terms=$out/.terms
    {
        hostname
        hostname -f 2>/dev/null || true
        json "$ETC/fleet.json" '"\n".join([c["rearAdmiral"]["id"], c["rearAdmiral"].get("name", "")]
            + [x.get(k, "") for x in c.get("captains", []) for k in ("id", "name")] + c.get("operatorUsers", []))'
        json "$ETC/engineer.json" 'c["irc"]["account"]'
        getent passwd | awk -F: '$3 >= 1000 && $1 != "nobody" || $1 ~ /^ss-/ {print $1}'
    } | grep -v -x -F -e root -e "$ENGINEER" "${keep[@]/#/-e}" | grep -v '^ss-fleet-' | grep . >"$terms" || true
    python3 - "$out" "$terms" <<'PY'
import pathlib, re, sys
out, terms = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
names = sorted({t for t in terms.read_text().split() if len(t) > 2}, key=len, reverse=True)
patterns = [(re.compile(r"(?i)([a-z][a-z0-9+.-]*://)[^/@\s]+@"), r"\1"),
            (re.compile(r"(?i)\b(bearer|token|password|secret|key)([\"']?\s*[:=]\s*[\"']?|\s+)[^\s\"',]+"), r"\1\2<redacted>"),
            (re.compile(r"\bsenr1\.[A-Za-z0-9_-]+"), "<redacted>"),
            (re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b"), "<ip>"),
            (re.compile(r"\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}\b", re.I), "<ip>")]
patterns += [(re.compile(rf"(?<![\w-]){re.escape(n)}(?![\w-])"), f"<name-{i}>") for i, n in enumerate(names, 1)]
for path in out.rglob("*"):
    if path.is_file() and path != terms:
        text = path.read_text(errors="replace")
        for pattern, replacement in patterns:
            text = pattern.sub(replacement, text)
        path.write_text(text)
terms.unlink()
PY
}

finish() {
    local status=$?
    unblock || true
    [[ $status == 0 ]] && outcome=passed || outcome="failed (exit $status)"
    printf '%s\n' "$outcome" >"$out/outcome.txt"
    log "$scenario: $outcome"
    redact
    printf 'Evidence: %s\n' "$out"
}
trap finish EXIT

log "scenario $scenario on a disposable VM; evidence in $out"
${scenario//-/_}
