#!/usr/bin/env bash
# Lock a fleet VM down: drop every inbound connection except SSH (and anything
# allowed explicitly), harden sshd, and keep the agents' Linux users away from
# operator-only services such as the development-sign-in API and from the
# cloud metadata service.
#
# Usage:
#   lockdown.sh isolate --operator USER [--operator USER2] [--operator-only-port PORT]...
#                       [--port-user PORT:USER]... [--protect-metadata] [--metadata-user USER]...
#   lockdown.sh revoke-metadata SNAPSHOT --operator USER --protect-metadata [--metadata-user USER]...
#   lockdown.sh restore-metadata SNAPSHOT
#   lockdown.sh apply   --operator USER [--operator USER2] [--ssh-from CIDR]...
#                       [--keep-ssh-user-policy]
#                       [--tailscale | --cloudflare] [--ssh-port PORT]... [--allow-port PORT]...
#                       [--private-ingress INTERFACE,ADDRESS,CLIENT-CIDR[,PORT,PORT]]
#                       [isolate options | --inbound-only] [--timeout SECONDS] [--confirm-now]
#   lockdown.sh confirm [ID]   keep the pending change (only if its ID is ID) and load it at boot
#   lockdown.sh confirm-id ID  confirm that exact pending change or verify it is already confirmed
#   lockdown.sh applied-id     the last applied change's ID, and its rollback deadline while it is pending
#   lockdown.sh pending-id     the ID of the change awaiting confirmation, if any
#   lockdown.sh rollback [--from-timer]
#   lockdown.sh status
#   lockdown.sh boot           load agent isolation and confirmed inbound rules, then recover any pending change
#
# Agent isolation (`isolate`, table inet subspace_isolation) only limits what
# users other than root and the operators can connect to, so it cannot lock
# you out: it applies at once, loads at boot and survives inbound lockdown rollback.
# --operator-only-port keeps a loopback or container port to root and the
# operators; --port-user also lets one service user reach one of those ports,
# such as Stargate's gateway user the API for agent dispatch. --protect-metadata
# does the same for the cloud metadata service, plus any --metadata-user accounts.
# Guided setup applies isolation before starting services. It uses --inbound-only
# to confirm the inbound firewall separately.
#
# The inbound firewall and sshd hardening (`apply`, table inet subspace_lockdown)
# can lock you out, so a change stays pending: `apply` schedules a rollback
# (default 180 s) and prints the change's ID. From a NEW SSH session, run
# `lockdown.sh confirm ID` to keep it. A rollback or a restart while it is
# pending returns to the last confirmed rules and sshd settings. With nothing
# pending, a manual rollback removes the inbound firewall and sshd hardening
# entirely (agent isolation stays). A re-apply that changes nothing leaves the
# confirmed rules alone. `--confirm-now` skips the timer and is meant for a
# local console.
#
# --tailscale accepts SSH on the tailnet interface; --cloudflare accepts it only
# through cloudflared on loopback. Without either (or --ssh-from), SSH is open
# on every interface and the cloud firewall must restrict it. SSH ports default
# to those sshd and ssh.socket listen on; --ssh-port replaces them. --allow-port
# accepts TCP from private source addresses only, also for ports Docker publishes.
# --keep-ssh-user-policy is for an existing key-only SSH policy, including
# its Match blocks. It retains that policy's user authorisation and requires
# an explicit SSH source.
set -euo pipefail
umask 077
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

state=/etc/subspace-lockdown
rules=$state/rules.nft
pending=$state/pending.nft
isolation=$state/isolation.nft
sshd_conf=/etc/ssh/sshd_config.d/00-subspace-lockdown.conf
backup=$state/sshd-previous.conf
# A rollback in progress, from restore_pending until both the firewall rules and the sshd settings are back: only a
# completed recovery is a verified rollback (confirm-id).
recovering=$state/recovering
rollback_unit=subspace-lockdown-rollback
private_ingress_unit=subspace-private-network.service
gateway_unit=subspace-fleet-gateway.service
boot_unit=/etc/systemd/system/subspace-lockdown.service
stable=/usr/local/sbin/subspace-lockdown
self=$(realpath -- "${BASH_SOURCE[0]}")
locked=false

die() { printf 'lockdown: %s\n' "$*" >&2; exit 1; }
say() { printf 'lockdown: %s\n' "$*"; }
(( EUID == 0 )) || die 'Run as root.'

private_v4='{ 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10 }'
private_v6='{ fc00::/7, fe80::/10 }'

unique_list() { printf '%s\n' "$@" | awk 'NF && !seen[$0]++' | paste -sd, -; }

parse_private_ingress() {
    [[ $1 =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14},[0-9a-fA-F:.]+,[0-9a-fA-F:.]+/[0-9]{1,3}(,[1-9][0-9]{0,4},[1-9][0-9]{0,4})?$ ]] \
        || die 'Invalid --private-ingress.'
    IFS=, read -r private_if private_ip private_clients private_https private_irc <<<"$1"
    if [[ -z $private_https ]]; then
        # Also accept the original three-field option when invoked directly through setup.
        local ports
        ports=$(python3 -B "${self%/*}/private_network.py" ports) || die 'Could not read the managed ingress ports.'
        IFS=, read -r private_https private_irc <<<"$ports"
    fi
    (( private_https >= 1 && private_https <= 65535 && private_irc >= 1 && private_irc <= 65535 &&
       private_https != private_irc )) || die 'Invalid private ingress ports.'
    private_family=ip
    [[ $private_ip != *:* ]] || private_family=ip6
}

ssh_listen_ports() {
    # Every port sshd is configured for, plus ssh.socket's when SSH is socket-activated
    # (an ssh.socket override can listen on a port sshd -T does not report).
    local config
    config=$(sshd -T 2>/dev/null) || config=
    awk '$1 == "port" { print $2 } $1 == "listenaddress" { n = split($2, part, ":"); print part[n] }' <<<"$config"
    if systemctl is-active --quiet ssh.socket 2>/dev/null; then
        systemctl show -p Listen --value ssh.socket 2>/dev/null | grep -oE '[0-9]+ \(Stream\)' | cut -d' ' -f1
    fi
}

parse() {
    # parse OPTIONS...: set the option globals shared by isolate and apply.
    operators=() v4=() v6=() allow=() protected=() ssh_ports=() metadata_users=() port_users=()
    operator_uids=() metadata_uids=() port_uids=()
    tailscale=false cloudflare=false protect_metadata=false keep_ssh_user_policy=false
    private_ip=''
    local user source uid operator_pattern='^[a-z_][a-z0-9_.-]{0,31}$'
    while (( $# )); do
        case $1 in
            --operator) operators+=("${2:?}"); shift 2 ;;
            --keep-ssh-user-policy) keep_ssh_user_policy=true; shift ;;
            --ssh-from)
                source=${2:?}
                [[ $source =~ ^[0-9a-fA-F:./]+$ ]] || die "Invalid --ssh-from $source."
                if [[ $source == *:* ]]; then v6+=("$source"); else v4+=("$source"); fi
                shift 2 ;;
            --tailscale) tailscale=true; shift ;;
            --cloudflare) cloudflare=true; shift ;;
            --allow-port) [[ ${2:?} =~ ^[0-9]{1,5}$ ]] || die 'Invalid --allow-port.'; allow+=("$2"); shift 2 ;;
            --private-ingress)
                parse_private_ingress "${2:?}"
                shift 2 ;;
            --operator-only-port) [[ ${2:?} =~ ^[0-9]{1,5}$ ]] || die 'Invalid --operator-only-port.'; protected+=("$2"); shift 2 ;;
            --ssh-port) [[ ${2:?} =~ ^[0-9]{1,5}$ ]] || die 'Invalid --ssh-port.'; ssh_ports+=("$2"); shift 2 ;;
            --protect-metadata) protect_metadata=true; shift ;;
            --metadata-user) metadata_users+=("${2:?}"); shift 2 ;;
            --port-user)
                [[ ${2:?} =~ ^[0-9]{1,5}:[a-z_][a-z0-9_.-]{0,31}$ ]] || die 'Invalid --port-user (use PORT:USER).'
                port_users+=("$2"); shift 2 ;;
            *) die "Unknown option $1." ;;
        esac
    done
    if "$keep_ssh_user_policy"; then
        (( ${#v4[@]} + ${#v6[@]} )) || die '--keep-ssh-user-policy requires --ssh-from.'
        operator_pattern='^[a-zA-Z_][a-zA-Z0-9_.-]*(@[a-zA-Z0-9][a-zA-Z0-9.-]*)?$'
    fi
    (( ${#operators[@]} )) || die 'Name at least one --operator (the Linux login you SSH in with).'
    for user in "${operators[@]}"; do
        [[ $user =~ $operator_pattern && $user != root ]] || die "Invalid operator $user."
        uid=$(id -u -- "$user" 2>/dev/null) || die "No Linux user $user."
        operator_uids+=("$uid")
    done
    for user in ${metadata_users[@]+"${metadata_users[@]}"}; do
        [[ $user =~ ^[a-z_][a-z0-9_.-]{0,31}$ && $user != root ]] || die "Invalid metadata user $user."
        uid=$(id -u -- "$user" 2>/dev/null) || die "No Linux user $user."
        metadata_uids+=("$uid")
    done
    for user in ${port_users[@]+"${port_users[@]}"}; do
        [[ ${user#*:} != root ]] || die 'Invalid --port-user root.'
        uid=$(id -u -- "${user#*:}" 2>/dev/null) || die "No Linux user ${user#*:}."
        port_uids+=("${user%%:*}:$uid")
    done
    if grep -Eqs '"keyVault": *"[^"]+"' /root/fleet/answers.json; then
        protect_metadata=true  # A Key Vault identity on this VM must never reach the agents.
    fi
}

isolation_wanted() { "$protect_metadata" || (( ${#protected[@]} )); }

metadata_access() {
    # List the destinations blocked for this UID.
    awk -v uid="$2" '
        $1 ~ /^ip6?$/ && $2 == "daddr" && / skuid != .* reject( with |$)/ {
            address = $3
            sub(/^.* skuid != /, "")
            sub(/ reject.*$/, "")
            count = split($0, parts, /[{},[:space:]]+/)
            for (i = 1; i <= count; i++)
                if (parts[i] == uid) next
            print address
        }
    ' "$1"
}

running_service_uid() {
    local properties pid
    properties=$(systemctl show -p LoadState -p MainPID "$gateway_unit") ||
        [[ $properties == *LoadState=not-found* ]] || return 1
    pid=$(sed -n 's/^MainPID=//p' <<<"$properties")
    [[ $pid =~ ^[1-9][0-9]*$ ]] || return 0
    # nft matches the filesystem UID recorded on the process's sockets.
    awk '/^Uid:/ { print $5; found=1 } END { exit !found }' "/proc/$pid/status"
}

render_isolation() {
    local -a metadata=()
    if "$protect_metadata"; then
        metadata=(--metadata-users ${metadata_uids[@]+"${metadata_uids[@]}"})
    fi
    python3 -B "${self%/*}/../lib/network.py" isolation-rules "${operator_uids[@]}" \
        --protected ${protected[@]+"${protected[@]}"} --port-users ${port_uids[@]+"${port_uids[@]}"} \
        ${metadata[@]+"${metadata[@]}"}
}

private_ingress_rules() {
    printf 'iifname "%s" %s saddr %s accept\ndrop\n' "$private_if" "$private_family" "$1"
}

input_hook='type filter hook input'
input_policy='policy drop;'
input_prefix() {
    # input_prefix [FIRST SECOND]: the private ports in this order, by default as configured.
    printf 'iif "lo" accept\n'
    if [[ -n $private_ip ]]; then
        printf 'ct state invalid drop\n%s daddr %s tcp dport { %s, %s } jump private_ingress\n' \
            "$private_family" "$private_ip" "${1:-$private_https}" "${2:-$private_irc}"
    fi
}

live_chain() {
    timeout -k 1s 10s nft list chain inet subspace_lockdown "$1" 2>/dev/null | awk '
        { sub(/^[[:space:]]+/, ""); sub(/[[:space:]]+$/, "") }
        NF && $0 != "}" && $0 !~ /^(table |chain )/ { print }
    '
}

check_private_ingress() {
    local clients rules header prefix
    parse_private_ingress "$1"
    clients=$private_clients
    # nft lists singleton networks as bare addresses.
    case "$private_family:${clients##*/}" in ip:32|ip6:128) clients=${clients%/*} ;; esac
    rules=$(live_chain private_ingress) || die 'Private network command failed (nft list).'
    [[ $rules == "$(private_ingress_rules "$clients")" ]] \
        || die 'The private ingress allow-list or its default drop is missing.'
    rules=$(live_chain input) || die 'Private network command failed (nft list).'
    header=${rules%%$'\n'*}
    rules=${rules#*$'\n'}
    # The restriction must run before any general accepts, including established traffic. nft
    # lists the elements of the two-port set in an order of its own, so accept either.
    for prefix in "$(input_prefix "$private_https" "$private_irc")" "$(input_prefix "$private_irc" "$private_https")"; do
        if [[ $header == "$input_hook "*"$input_policy" && ( $rules == "$prefix" || $rules == "$prefix"$'\n'* ) ]]; then
            return 0
        fi
    done
    die 'Lockdown does not apply the allow-list to the private TLS listeners.'
}

render_lockdown() {
    local rules_new=$1 sshd_new=$2 ssh_port_set allow_set
    if (( ${#ssh_ports[@]} == 0 )); then
        mapfile -t ssh_ports < <(ssh_listen_ports)
        (( ${#ssh_ports[@]} )) || die 'Could not find the SSH port. Check sshd or pass --ssh-port.'
    fi
    ssh_port_set="{ $(unique_list "${ssh_ports[@]}") }"
    allow_set="{ $(unique_list ${allow[@]+"${allow[@]}"}) }"
    {
        printf 'add table inet subspace_lockdown\ndelete table inet subspace_lockdown\n'
        printf 'table inet subspace_lockdown {\n'
        if [[ -n $private_ip ]]; then
            printf '    chain private_ingress {\n'
            private_ingress_rules "$private_clients" | sed 's/^/        /'
            printf '    }\n'
        fi
        if (( ${#allow[@]} )); then
            # Filter allowed ports before Docker's DNAT sends published ones through FORWARD.
            printf '    chain prerouting {\n'
            printf '        type filter hook prerouting priority -110; policy accept;\n'
            printf '        iif "lo" accept\n'
            printf '        ct state established,related accept\n'
            printf '        tcp dport %s ip saddr != %s drop\n' "$allow_set" "$private_v4"
            printf '        tcp dport %s ip6 saddr != %s drop\n' "$allow_set" "$private_v6"
            printf '    }\n'
        fi
        printf '    chain input {\n'
        printf '        %s priority filter - 10; %s\n' "$input_hook" "$input_policy"
        input_prefix | sed 's/^/        /'
        printf '        ct state established,related accept\n'
        if [[ -z $private_ip ]]; then
            printf '        ct state invalid drop\n'
        fi
        printf '        meta l4proto icmp icmp type { echo-request, destination-unreachable, time-exceeded, parameter-problem } limit rate 20/second accept\n'
        printf '        meta l4proto ipv6-icmp accept\n'
        printf '        udp sport 67 udp dport 68 accept\n'
        printf '        udp sport 547 udp dport 546 accept\n'
        if "$tailscale"; then
            printf '        iifname "tailscale0" tcp dport %s accept\n' "$ssh_port_set"
            printf '        udp dport 41641 accept\n'
        fi
        if (( ${#v4[@]} )); then
            printf '        ip saddr { %s } tcp dport %s accept\n' "$(unique_list "${v4[@]}")" "$ssh_port_set"
        fi
        if (( ${#v6[@]} )); then
            printf '        ip6 saddr { %s } tcp dport %s accept\n' "$(unique_list "${v6[@]}")" "$ssh_port_set"
        fi
        if ! "$tailscale" && ! "$cloudflare" && (( ${#v4[@]} + ${#v6[@]} == 0 )); then
            printf '        tcp dport %s accept\n' "$ssh_port_set"
        fi
        if (( ${#allow[@]} )); then
            printf '        ip saddr %s tcp dport %s accept\n' "$private_v4" "$allow_set"
            printf '        ip6 saddr %s tcp dport %s accept\n' "$private_v6" "$allow_set"
        fi
        printf '    }\n'
        printf '}\n'
    } > "$rules_new"

    {
        printf '# Managed by subspace-installer/vm/lockdown.sh. Run "lockdown.sh rollback" to remove.\n'
        printf 'PasswordAuthentication no\n'
        printf 'KbdInteractiveAuthentication no\n'
        printf 'PermitEmptyPasswords no\n'
        printf 'PermitRootLogin no\n'
        printf 'PubkeyAuthentication yes\n'
        printf 'AuthenticationMethods publickey\n'
        if ! "$keep_ssh_user_policy"; then printf 'AllowUsers %s\n' "${operators[*]}"; fi
        printf 'AllowAgentForwarding no\n'
        printf 'AllowTcpForwarding local\n'
        printf 'AllowStreamLocalForwarding no\n'
        printf 'GatewayPorts no\n'
        printf 'PermitTunnel no\n'
        printf 'X11Forwarding no\n'
        printf 'PermitUserEnvironment no\n'
        printf 'MaxAuthTries 6\n'
        printf 'LoginGraceTime 30\n'
        printf 'ClientAliveInterval 60\n'
        printf 'ClientAliveCountMax 3\n'
    } > "$sshd_new"
}

change_id() {
    # A short ID for the contents of the staged files.
    cat -- "$@" | sha256sum | cut -c1-16
}

reload_sshd() {
    local unit code
    for unit in ssh.service sshd.service; do
        code=0
        systemctl is-active --quiet "$unit" || code=$?
        case $code in
            0) systemctl reload "$unit"; return ;;
            3|4) ;;  # Inactive or not installed. At boot there may be no running daemon yet.
            *) return "$code" ;;
        esac
    done
}

lock_state() {
    if "$locked"; then return; fi
    install -d -m 0700 "$state"
    exec 9>"$state/lock"
    flock -x 9
    locked=true
}

active_rollback_unit() {
    local unit
    unit=$(cat "$state/rollback-unit" 2>/dev/null) || unit=$rollback_unit
    case $unit in "$rollback_unit"|"$rollback_unit-next") printf '%s\n' "$unit" ;; *) die 'Invalid rollback timer state.' ;; esac
}

cancel_rollback() {
    local unit
    if (( $# == 0 )); then set -- "$rollback_unit" "$rollback_unit-next"; fi
    for unit; do
        systemctl stop "$unit.timer" "$unit.service" >/dev/null 2>&1 || true
        systemctl reset-failed "$unit.timer" "$unit.service" >/dev/null 2>&1 || true
    done
}

arm_rollback() {
    local timeout=$1 previous next deadline
    previous=$(active_rollback_unit) || return
    if [[ $previous == "$rollback_unit" ]]; then next=$rollback_unit-next; else next=$rollback_unit; fi
    cancel_rollback "$next"  # An interrupted retry can leave this unused slot occupied.
    # The deadline in Unix time (the host's receipt) and on the timer's own clock, CLOCK_MONOTONIC, which setup's
    # watchdog keeps to, so a wall-clock step cannot move it. Taken before the timer starts: never later than its.
    deadline=$(python3 -B -c 'import sys, time; t = int(sys.argv[1]); print(int(time.time()) + t, int(time.monotonic()) + t)' \
        "$timeout") || return
    systemd-run --quiet --unit "$next" --on-active="${timeout}s" --timer-property=AccuracySec=1s \
        "$stable" rollback --from-timer "$next" || return
    # The old change still has its timer until the replacement is armed and becomes authoritative.
    printf '%s\n' "$next" > "$state/rollback-unit.new" && mv -Tf -- "$state/rollback-unit.new" "$state/rollback-unit" || return
    cancel_rollback "$previous"
    printf '%s\n' "$deadline" > "$state/applied.deadline"
}

stop_rollback_timer() {
    # From inside the rollback service itself: stopping the service would kill this run.
    systemctl stop "$1.timer" >/dev/null 2>&1 || true
}

stop_private_ingress() {
    if [[ -f /etc/systemd/system/$private_ingress_unit ]]; then
        # Do not block SSH recovery if systemd cannot stop the relay: its own checker also verifies the firewall.
        systemctl "$@" "$private_ingress_unit" || say "could not stop private ingress; check $private_ingress_unit after recovery."
    fi
}

start_private_ingress() {
    local expected=$1 current
    # Serialise the entire activation with rollback, not just the firewall check in ExecStartPre.
    lock_state
    if awaiting_confirmation; then current=$(cat "$state/pending.id"); else current=$(confirmed_id); fi
    [[ -n $expected && $current == "$expected" ]] ||
        die 'The lockdown change rolled back or was replaced before private ingress could start. Run setup again.'
    # Wait for readiness, but bound the time this can hold up SSH recovery.
    # Keep both the timeout and its child in setup's watchdog group; only this waiting shell owns fd 9.
    if ! timeout --foreground -k 2s 30s systemctl enable --now "$private_ingress_unit" 9>&-; then
        timeout --foreground -k 2s 5s systemctl disable --now --no-block "$private_ingress_unit" 9>&- || true
        die 'Could not start private ingress. Check the systemd journal and run setup again.'
    fi
}

run_change() (
    local action=$1 source=${self%/vm/lockdown.sh} staging bundle version
    shift
    # Run the command and its renderer from the bundle we will install.
    if [[ $source == "$state"/run.*/installer-* ]]; then
        "$action" "${source%/*}" "$@"
        return
    fi
    install -d -m 0700 "$state"
    staging=$(mktemp -d "$state/run.XXXXXX")
    trap 'rm -rf -- "$staging"' EXIT
    bundle=$staging/bundle
    mkdir -- "$bundle"
    # Pin the source directory for all copies. A missing file aborts staging.
    (
        cd -- "$source" &&
            install -D -m 0755 -- vm/lockdown.sh "$bundle/vm/lockdown.sh" &&
            install -D -m 0644 -- lib/network.py "$bundle/lib/network.py" &&
            install -D -m 0644 -- vm/private_network.py "$bundle/vm/private_network.py"
    ) || die 'Could not stage the lockdown bundle.'
    version=$(change_id "$bundle/vm/lockdown.sh" "$bundle/lib/network.py" "$bundle/vm/private_network.py")
    mv -T -- "$bundle" "$staging/installer-$version"
    "$staging/installer-$version/vm/lockdown.sh" "$action" "$@"
)

publish_bundle() {
    local bundle=${self%/vm/lockdown.sh} installed
    # Keep boot and rollback independent of bootstrap. Switch the command and renderer together.
    installed=$state/${bundle##*/}
    if [[ ! -d $installed ]]; then
        mv -T -- "$bundle" "$installed" || return 1
    fi
    ln -sfnT -- "$installed/vm/lockdown.sh" "$stable.new" || return 1
    if ! mv -fT -- "$stable.new" "$stable"; then
        rm -f -- "$stable.new"
        return 1
    fi
}

install_boot_unit() (
    local work was_enabled=false
    work=$(mktemp -d "$boot_unit.XXXXXX") || return 1
    trap 'rm -rf -- "$work"' EXIT
    cat > "$work/next" <<UNIT || return 1
[Unit]
Description=Subspace fleet VM lockdown firewall
DefaultDependencies=no
Before=network-pre.target
Wants=network-pre.target
After=local-fs.target

[Service]
Type=oneshot
RemainAfterExit=yes
# Recovery runs sshd -t before ssh.service creates its privilege-separation directory.
RuntimeDirectory=sshd
RuntimeDirectoryMode=0755
RuntimeDirectoryPreserve=yes
ExecStart=$stable boot

[Install]
WantedBy=sysinit.target
UNIT
    if [[ -e $boot_unit || -L $boot_unit ]]; then
        cp -aT -- "$boot_unit" "$work/previous" || return 1
    fi
    if systemctl is-enabled --quiet subspace-lockdown.service 2>/dev/null; then was_enabled=true; fi
    mv -fT -- "$work/next" "$boot_unit" || return 1
    if systemctl daemon-reload; then
        if systemctl enable --quiet subspace-lockdown.service && publish_bundle; then
            return 0
        fi
        if ! "$was_enabled"; then
            systemctl disable --quiet --no-reload subspace-lockdown.service ||
                say 'could not undo boot-unit enablement.' >&2
        fi
    fi

    if [[ -e $work/previous || -L $work/previous ]]; then
        if ! mv -fT -- "$work/previous" "$boot_unit"; then
            trap - EXIT
            say "could not restore the boot unit from $work/previous." >&2
        fi
    else
        rm -f -- "$boot_unit" || say 'could not remove the new boot unit.' >&2
    fi
    systemctl daemon-reload || say 'could not reload the restored boot-unit configuration.' >&2
    return 1
)

snapshot_isolation() {
    # JSON keeps details such as an inet reject type that nft's text listing can omit.
    {
        if "$1"; then
            nft -j list table inet subspace_isolation
        else
            printf '%s\n' '{"nftables":[]}'
        fi
    } | python3 -B -c '
import json
import sys

snapshot = json.load(sys.stdin)["nftables"]
table = {"table": {"family": "inet", "name": "subspace_isolation"}}
# Replace the current table in one transaction, even if it is absent.
json.dump({"nftables": [{"add": table}, {"delete": table}, *snapshot]}, sys.stdout)
'
}

stop_gateway_for_metadata_revocation() {
    local staged=$1 current=$2 uid before='' after changed
    # Stop an indeterminate running gateway as well.
    if uid=$(running_service_uid); then
        [[ -n $uid ]] || return 0
        if [[ -s $current ]]; then before=$(metadata_access "$current" "$uid" | sort -u) || return 1; fi
        after=$(metadata_access "$staged" "$uid" | sort -u) || return 1
        changed=$(comm -13 <(printf '%s\n' "$before") <(printf '%s\n' "$after")) || return 1
        [[ -n $changed ]] || return 0
    fi
    systemctl stop "$gateway_unit"
}

metadata_policy() {
    python3 -B - "$@" <<'PYTHON'
import json
from pathlib import Path
import re
import sys

rule = re.compile(r"(^[ \t]*ip6? daddr ([0-9a-fA-F:.]+) meta skuid != )"
                  r"([0-9]+|\{[0-9, \t]+\})( reject(?: with icmpx port-unreachable)?$)", re.M)
metadata_chain = re.compile(r"^    chain metadata_destinations \{\n.*?^    \}\n", re.M | re.S)
output_hook = "        type filter hook output priority -110; policy accept;\n"
jump = "        jump metadata_destinations\n"


def ids(match):
    return {int(uid) for uid in re.findall(r"\d+", match[3])}


def allowed(policy):
    return {match[2]: ids(match) for match in rule.finditer(policy)}


def replace(match, uids):
    if uids == ids(match):
        return match[0]
    values = ", ".join(map(str, sorted(uids | {0})))
    return match[1] + ("{ " + values + " }" if "," in values else values) + match[4]


action, ceiling_path, current_path, *extra = sys.argv[1:]
ceiling = allowed(Path(ceiling_path).read_text())
current = Path(current_path).read_text()
if action == "restrict":
    print(rule.sub(lambda match: replace(match, ids(match) & ceiling.get(match[2], ids(match))), current), end="")
elif action == "revoke":
    # Upgrade legacy inline rules while retaining the output chain's port policy.
    template = Path(extra[0]).read_text()
    old = allowed(current)
    chain = metadata_chain.search(template)[0]
    chain = rule.sub(lambda match: replace(match, old.get(match[2], {0}) & ceiling[match[2]]), chain)
    output = metadata_chain.sub("", current).replace(jump, "")
    output = rule.sub("", output)
    if output_hook not in output:
        output = metadata_chain.sub("", template).replace(jump, "")
    print(output.replace(output_hook, output_hook + jump).removesuffix("}\n") + chain + "}\n", end="")
elif action == "recover-live":
    # Remove only the saved exemptions that the new policy revokes. Keep live-only rules
    # and exemptions, including the details that nft's text listing can omit.
    revoked = {address: uids - ceiling.get(address, uids) for address, uids in allowed(current).items()}
    snapshot = json.loads(Path(extra[0]).read_text())
    for item in snapshot["nftables"]:
        entry = item.get("rule", {})
        matches = [expr["match"] for expr in entry.get("expr", []) if "match" in expr]
        address = next((match["right"] for match in matches
                        if isinstance(match["left"], dict)
                        and match["left"].get("payload", {}).get("field") == "daddr"
                        and isinstance(match["right"], str)), None)
        removed = revoked.get(address)
        if not removed or not any("reject" in expr for expr in entry["expr"]):
            continue
        for match in matches:
            if (match["op"] == "!=" and isinstance(match["left"], dict)
                    and match["left"].get("meta", {}).get("key") == "skuid"):
                right = match["right"]
                uids = set(right["set"] if isinstance(right, dict) else [right])
                if uids & removed:
                    values = sorted((uids - removed) | {0})
                    match["right"] = {"set": values} if len(values) > 1 else values[0]
    json.dump(snapshot, sys.stdout)
PYTHON
}

update_metadata() {
    # Keep the current port policy, including any restrictions installed during cutover.
    local action=$1 staging=$2 snapshot=$3 stopped=true
    shift 3
    ensure_nft
    lock_state
    local next=$staging/isolation.nft.new live=$staging/isolation.live
    if [[ $action == revoke ]]; then
        parse "$@"
        protect_metadata=true
        render_isolation > "$staging/allowed.nft"
        python3 -B "${self%/*}/../lib/network.py" isolation-rules 0 --metadata-users > "$staging/root.nft"
        local current=$isolation
        if [[ ! -f $current ]]; then current=$staging/root.nft; fi
        metadata_policy revoke "$staging/allowed.nft" "$current" "$staging/root.nft" > "$next"
    else
        metadata_policy restrict "$snapshot" "$isolation" > "$next"
    fi
    # A saved exemption may already be absent from the kernel.
    if nft -nn list table inet subspace_isolation > "$live" 2>/dev/null; then
        metadata_policy restrict "$live" "$next" > "$staging/limited.nft"
        mv -fT -- "$staging/limited.nft" "$next"
    else
        : > "$live"
    fi
    if [[ $action == revoke ]]; then cp -- "$next" "$snapshot"; fi
    stop_gateway_for_metadata_revocation "$next" "$live" || stopped=false
    mv -fT -- "$next" "$isolation"
    sync
    nft -f "$isolation" || die 'Could not load the metadata revocations.'
    "$stopped" || die 'Could not stop the gateway before revoking metadata access.'
    if [[ $action == revoke ]]; then
        install_boot_unit || die 'Could not install the boot unit.'
    fi
}

load_isolation() {
    local staging=$1 next previous live recovery error tables live_present=false saved=false loaded=false
    local -a recovery_format=(-j)
    next=$staging/isolation.nft.new
    previous=$staging/isolation.previous
    live=$staging/isolation.live.json
    recovery=$staging/isolation.recovery.json
    lock_state
    render_isolation > "$next" || die 'Could not generate the agent isolation rules.'
    tables=$(nft list tables) || die 'Could not prepare live agent isolation recovery.'
    if grep -Fxq 'table inet subspace_isolation' <<< "$tables"; then live_present=true; fi
    if ! snapshot_isolation "$live_present" > "$live"; then
        die 'Could not prepare live agent isolation recovery.'
    fi
    if [[ -f $isolation ]]; then
        metadata_policy restrict "$next" "$isolation" > "$previous"
        if "$live_present"; then
            metadata_policy recover-live "$next" "$isolation" "$live" > "$recovery"
        else
            # Reinstall the restricted saved policy if there was no live table to restore.
            recovery=$staging/isolation.recovery.nft
            cp -- "$previous" "$recovery"
            recovery_format=()
        fi
    else
        cp -- "$live" "$recovery"
    fi
    nft ${recovery_format[@]+"${recovery_format[@]}"} -c -f "$recovery" ||
        die 'Could not prepare live agent isolation recovery.'
    # Prefer the live rules when deciding whether the gateway needs to stop.
    if ! nft -nn list table inet subspace_isolation > "$staging/isolation.live" 2>/dev/null; then
        : > "$staging/isolation.live"
    fi
    if ! stop_gateway_for_metadata_revocation "$next" "$staging/isolation.live"; then
        error='Could not stop the gateway before revoking metadata access.'
    elif [[ ! -s $next ]] || ! nft -c -f "$next"; then
        error='The generated agent isolation rules are invalid; nothing changed beyond any metadata revocations.'
    elif ! mv -fT -- "$next" "$isolation"; then
        error='Could not save the agent isolation rules.'
    else
        saved=true
        if ! nft -f "$isolation"; then
            error='Could not load agent isolation.'
        else
            loaded=true
            if install_boot_unit; then
                sync
                return
            fi
            error='Could not install the boot unit.'
        fi
    fi

    if [[ -f $previous ]]; then
        if ! cmp -s -- "$previous" "$isolation" && ! mv -fT -- "$previous" "$isolation"; then
            local backup_file
            backup_file=$(mktemp "$state/isolation-previous.XXXXXX")
            cp -- "$previous" "$backup_file"
            error+=" Could not restore the saved policy from $backup_file."
        fi
    elif "$saved" && ! rm -f -- "$isolation"; then
        error+=' Could not remove the saved policy.'
    fi
    if { "$loaded" || ! cmp -s -- "$live" "$recovery"; } &&
        ! nft ${recovery_format[@]+"${recovery_format[@]}"} -f "$recovery"; then
        local recovery_file
        recovery_file=$(mktemp "$state/isolation-recovery.XXXXXX")
        cp -- "$recovery" "$recovery_file"
        error+=" Could not restore the live policy from $recovery_file."
    fi
    sync
    die "$error"
}

ensure_nft() {
    command -v nft >/dev/null || { apt-get update -qq; DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends nftables; }
}

revoke-metadata() { update_metadata revoke "$@"; }
restore-metadata() { update_metadata restore "$@"; }

isolate() {
    local staging=$1
    shift
    ensure_nft
    parse "$@"
    load_isolation "$staging"
    if isolation_wanted; then
        say 'agent isolation loaded: only root and the operators reach operator-only ports and cloud metadata.'
    else
        say 'agent isolation is off.'
    fi
}

apply() {
    local timeout=180 confirm_now=false inbound_only=false staging=$1 id
    shift
    local -a args=()
    while (( $# )); do
        case $1 in
            --timeout) [[ ${2:?} =~ ^[0-9]+$ ]] || die 'Invalid --timeout.'; timeout=$2; shift 2 ;;
            --confirm-now) confirm_now=true; shift ;;
            --inbound-only) inbound_only=true; shift ;;
            --no-wait) shift ;;  # Accepted for compatibility; apply never waits.
            *) args+=("$1"); shift ;;
        esac
    done
    lock_state
    ( finish_recovery ) || die 'Lockdown recovery is unfinished. Fix the errors above and run sudo subspace-setup lockdown rollback before applying again.'
    finish_confirmation
    ensure_nft 9>&-
    parse "${args[@]}"
    render_lockdown "$staging/rules.nft.new" "$staging/sshd.conf.new"
    nft -c -f "$staging/rules.nft.new" || die 'The generated firewall rules are invalid; nothing changed.'
    id=$(change_id "$staging/rules.nft.new" "$staging/sshd.conf.new")

    if ! "$inbound_only" && { isolation_wanted || [[ -f $isolation ]]; }; then
        load_isolation "$staging"
    else
        install_boot_unit || die 'Could not install the boot unit.'
    fi
    if [[ -z $private_ip ]]; then stop_private_ingress stop; fi
    if [[ ! -f $pending ]]; then
        if [[ $(confirmed_id) == "$id" ]] && cmp -s -- "$staging/sshd.conf.new" "$sshd_conf" &&
                sed '1{/^# lockdown-id /d;}' "$rules" | cmp -s -- "$staging/rules.nft.new" -; then
            nft -f "$rules"
            printf '%s\n' "$id" > "$state/applied.id"
            rm -f -- "$state/applied.deadline"
            cancel_rollback
            sync
            say "unchanged; the confirmed lockdown stays in place (ID $id)."
            return
        fi
        if [[ -f $sshd_conf ]]; then cp -p -- "$sshd_conf" "$backup"; else : > "$backup"; fi
    fi

    if "$confirm_now"; then
        rm -f -- "$state/applied.deadline"
    else
        arm_rollback "$timeout" || die 'Could not arm the replacement rollback timer; nothing new was applied.'
    fi
    # An interrupted retry must not leave the old confirmation ID naming the new rules.
    rm -f -- "$state/pending.id" "$state/applied.id"
    mv -f -- "$staging/rules.nft.new" "$pending"
    if ! sync; then
        rollback
        die 'Could not prepare lockdown recovery.'
    fi
    if ! install -m 0644 "$staging/sshd.conf.new" "$sshd_conf.new" || ! mv -f -- "$sshd_conf.new" "$sshd_conf"; then
        rollback
        die 'Could not install the hardened sshd settings.'
    fi
    if ! sshd -t; then
        rollback
        die 'sshd rejected the hardened settings; restored the previous ones.'
    fi
    if ! nft -f "$pending"; then
        rollback
        die 'Could not load the pending firewall rules.'
    fi
    if ! reload_sshd || ! printf '%q ' "${args[@]}" > "$state/arguments" ||
            ! printf '%s\n' "$id" > "$state/pending.id" || ! printf '%s\n' "$id" > "$state/applied.id" || ! sync; then
        rollback
        die 'Could not finish applying the lockdown.'
    fi
    if "$confirm_now"; then
        confirm "$id"
    else
        say "applied change $id. Rolls back automatically in ${timeout}s unless you run 'sudo $stable confirm $id' from a NEW SSH session."
    fi
}

restore_pending() {
    [[ -f $backup ]] || die 'Could not find the previous sshd settings for this pending change.'
    if ! { (set -o noclobber; : > "$recovering") 2>/dev/null || [[ -f $recovering && ! -L $recovering ]]; } ||
        ! sync -f -- "$state"; then
        die 'Could not durably record lockdown recovery; sshd settings were left untouched.'
    fi
    if [[ -s $backup ]]; then
        cp -p -- "$backup" "$sshd_conf.new" && mv -f -- "$sshd_conf.new" "$sshd_conf" || return 1
    else
        rm -f -- "$sshd_conf" "$sshd_conf.new" || return
    fi
    rm -f -- "$pending" "$state/pending.id" "$backup"
}

in_recovery() { [[ -e $recovering || -L $recovering ]]; }

finish_recovery() {
    in_recovery || return 0
    [[ -f $recovering && ! -L $recovering ]] || return 1
    if [[ -f $pending ]]; then restore_pending || return; fi
    if [[ -f $rules ]]; then
        nft -f "$rules" || return
    else
        local tables
        tables=$(nft list tables) || return
        if [[ $'\n'$tables$'\n' == *$'\ntable inet subspace_lockdown\n'* ]]; then
            nft delete table inet subspace_lockdown || return
        fi
    fi
    sshd -t && reload_sshd && sync -f -- "$state" && rm -f -- "$recovering"
}

confirmed_id() {
    local header
    if [[ -f $rules ]] && IFS= read -r header < "$rules" && [[ $header == '# lockdown-id '* ]]; then
        printf '%s\n' "${header#\# lockdown-id }"
    else
        cat "$state/rules.id" 2>/dev/null || true  # A lockdown confirmed by an older installer.
    fi
}

awaiting_confirmation() {
    [[ -f $pending && ! $pending -ef $rules ]]
}

finish_confirmation() {
    if [[ -f $pending && $pending -ef $rules ]]; then
        # A previous confirmation may have stopped immediately after the rename.
        sync -f -- "$state"
        rm -f -- "$pending" "$state/pending.id" "$backup" "$state/rules.id"
        sync -f -- "$state"
    fi
}

confirm() {
    local expected=${1:-} actual candidate=$state/confirm.new LC_ALL=C
    lock_state
    if in_recovery; then die 'Lockdown recovery is unfinished. Run sudo subspace-setup lockdown rollback.'; fi
    finish_confirmation
    if ! awaiting_confirmation; then
        [[ -n $expected && $(confirmed_id) == "$expected" ]] && return 0
        die 'Nothing is pending. The change may already have rolled back. Run setup again.'
    fi
    actual=$(cat "$state/pending.id" 2>/dev/null || true)
    [[ $actual =~ ^[0-9a-f]{16}$ ]] || die 'The pending change has no valid ID. Run setup again.'
    if [[ -n $expected && $expected != "$actual" ]]; then
        die "The pending change is ${actual:-unknown}, not $expected, so another run replaced it. Run setup again."
    fi
    systemctl enable --quiet subspace-lockdown.service 9>&-
    # Keep pending and the rollback backup authoritative until the single commit rename. A hard link lets boot,
    # rollback or a retry recognise that exact commit even if the confirmer dies before removing either file.
    rm -f -- "$candidate"  # An interrupted attempt may have left this name linked to pending.
    { printf '# lockdown-id %s\n' "$actual"; sed '1{/^# lockdown-id /d;}' "$pending"; } > "$candidate"
    mv -Tf -- "$candidate" "$pending"
    ln -- "$pending" "$candidate"
    sync -f -- "$state"
    mv -Tf -- "$candidate" "$rules"
    finish_confirmation
    cancel_rollback
    say "confirmed change ${actual:-unknown}. The firewall now loads at boot."
}

confirm_id() (
    # 42 is reserved for an observed rollback or replacement, not an unsuccessful confirmation.
    set -E
    trap 'exit 1' ERR
    local expected=$1 actual tables LC_ALL=C
    [[ $expected =~ ^[0-9a-f]{16}$ ]] || die 'Invalid lockdown ID.'
    lock_state
    finish_confirmation
    # A rollback still in progress is no verified outcome yet.
    if in_recovery; then die "A rollback is still in progress; lockdown $expected cannot be verified yet."; fi
    if awaiting_confirmation; then
        # A rollback that could not create its recovery record already stopped the timer. Its pending ID is not a
        # verified outcome, and must not be used to confirm or report a replacement.
        systemctl is-active --quiet "$(active_rollback_unit).timer" || die 'The pending rollback timer is no longer active.'
        actual=$(cat -- "$state/pending.id")
        [[ $actual =~ ^[0-9a-f]{16}$ ]] || die 'The pending change has no valid ID.'
        nft list table inet subspace_lockdown >/dev/null
        if [[ $actual != "$expected" ]]; then exit 42; fi
        confirm "$expected"
    elif [[ ! -e $rules && ! -L $rules ]]; then
        tables=$(nft list tables)
        if [[ $'\n'$tables$'\n' != *$'\ntable inet subspace_lockdown\n'* ]]; then exit 42; fi
    fi
    actual=$(confirmed_id)
    [[ -f $rules && $actual =~ ^[0-9a-f]{16}$ ]] || die "Cannot verify lockdown $expected."
    nft list table inet subspace_lockdown >/dev/null
    systemctl is-enabled --quiet subspace-lockdown.service
    if [[ $actual != "$expected" ]]; then exit 42; fi
)

boot() {
    local rules_ok=true
    lock_state
    if [[ -f $isolation ]]; then nft -f "$isolation" || true; fi
    # The boot unit failing does not stop networking. Load the confirmed firewall even if the SSH recovery below
    # cannot write its record or restore the backup. A failed load must not prevent that recovery either.
    if [[ -f $rules ]]; then nft -f "$rules" || rules_ok=false; fi
    finish_confirmation
    if [[ -f $pending ]]; then restore_pending; fi
    finish_recovery
    "$rules_ok"
}

delete_table() {
    if nft list table inet "$1" >/dev/null 2>&1; then
        nft delete table inet "$1"
    fi
}

rollback() {
    local from_timer=${1:-} unit=${2:-$rollback_unit}
    lock_state
    finish_confirmation
    if [[ $from_timer == --from-timer ]]; then
        [[ $(active_rollback_unit) == "$unit" ]] || return 0
        stop_rollback_timer "$unit"
    else
        cancel_rollback
    fi
    if [[ -f $pending ]] || in_recovery; then
        # A recovery an earlier rollback began and did not finish is finished, not skipped.
        if [[ -f $rules ]] && grep -Eq '^[[:space:]]*chain private_ingress[[:space:]]*\{' "$rules"; then
            stop_private_ingress stop
        else
            stop_private_ingress disable --now
        fi
        if [[ -f $pending ]]; then restore_pending; fi
        finish_recovery
        if [[ -f $rules ]]; then
            say 'rolled back to the last confirmed lockdown.'
        else
            say 'rolled back; no lockdown had been confirmed, so the inbound firewall is off. Agent isolation stays.'
        fi
    elif [[ $from_timer == --from-timer ]]; then
        return
    else
        stop_private_ingress disable --now
        delete_table subspace_lockdown
        rm -f -- "$rules" "$state/rules.id" "$sshd_conf" "$backup"
        if [[ ! -f $isolation ]]; then
            systemctl disable --quiet subspace-lockdown.service || true
            rm -f -- "$boot_unit"
            systemctl daemon-reload
        fi
        if sshd -t; then reload_sshd; fi
        sync
        say 'rolled back: inbound firewall and sshd hardening removed. Agent isolation stays; it never blocks your login.'
    fi
}

status() {
    if nft list table inet subspace_lockdown >/dev/null 2>&1; then
        say 'firewall: loaded'
    else
        say 'firewall: NOT loaded'
    fi
    if nft list table inet subspace_isolation >/dev/null 2>&1; then
        say 'isolation: loaded'
    else
        say 'isolation: NOT loaded'
    fi
    if [[ -f $rules ]] && systemctl is-enabled --quiet subspace-lockdown.service 2>/dev/null; then
        say "boot: confirmed rules load at boot (ID $(confirmed_id))"
    else
        say 'boot: no confirmed rules'
    fi
    if awaiting_confirmation; then
        say "rollback: PENDING change $(cat "$state/pending.id" 2>/dev/null || echo unknown); run confirm from a new SSH session to keep it"
    fi
    if [[ -f $sshd_conf ]]; then say "sshd: hardened ($sshd_conf)"; else say 'sshd: not hardened by lockdown'; fi
}

case ${1:-} in
    isolate|apply|revoke-metadata|restore-metadata) run_change "$@" ;;
    confirm) confirm "${2:-}" ;;
    confirm-id) confirm_id "${2:-}" ;;
    rollback) rollback "${2:-}" "${3:-$rollback_unit}" ;;
    status) status ;;
    boot) boot ;;
    applied-id)
        # The last applied change's ID, then while it is still pending its rollback deadline, in Unix time and on
        # CLOCK_MONOTONIC (arm_rollback).
        id=$(cat "$state/applied.id" 2>/dev/null) || exit 0
        if awaiting_confirmation && [[ $(cat "$state/pending.id" 2>/dev/null) == "$id" && -f $state/applied.deadline ]]; then
            printf '%s %s\n' "$id" "$(cat "$state/applied.deadline")"
        else
            printf '%s\n' "$id"
        fi ;;
    pending-id) if awaiting_confirmation; then cat -- "$state/pending.id" 2>/dev/null || echo unknown; fi ;;
    check-private-ingress) check_private_ingress "${2:-}" ;;
    start-private-ingress) start_private_ingress "${2:-}" ;;
    *) sed -n '2,/^set -euo pipefail/{ /^#/p; }' "$self" >&2; exit 2 ;;
esac
