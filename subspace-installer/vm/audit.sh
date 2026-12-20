#!/usr/bin/env bash
# Check that this fleet VM is private. Prints PASS, WARN or FAIL lines and
# exits 1 when anything FAILs. Read-only; safe to run at any time.
#
# Usage: audit.sh
set -uo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
here=$(dirname -- "$(realpath -- "${BASH_SOURCE[0]}")")

failures=0
pass() { printf 'PASS  %s\n' "$*"; }
warn() { printf 'WARN  %s\n' "$*"; }
fail() { printf 'FAIL  %s\n' "$*"; failures=$((failures + 1)); }

(( EUID == 0 )) || { echo 'audit: run as root (sudo).' >&2; exit 2; }

private_address() {
    local address=${1#[}
    address=${address%]}
    case $address in
        127.*|::1|localhost) return 0 ;;
        10.*|192.168.*|169.254.*|fe80:*|fc*|fd*) return 0 ;;
        172.1[6-9].*|172.2[0-9].*|172.3[01].*) return 0 ;;
        100.6[4-9].*|100.[7-9][0-9].*|100.1[01][0-9].*|100.12[0-7].*) return 0 ;;
    esac
    return 1
}

loopback_address() {
    local address=${1#[}
    case ${address%]} in
        127.*|::1|'::ffff:127.'*) return 0 ;;
    esac
    return 1
}

# Read the generated or live output chain, including its hook and policy, in rule order.
firewall_output_chain() {
    awk '
        !NF { next }
        { $1 = $1; sub(/ # handle [0-9]+$/, "") }
        !closed && /^chain output *\{$/ { in_output = 1; next }
        !in_output { next }
        $0 == "}" { in_output = 0; closed = 1; next }
        {
            if ($0 ~ /^counter( packets [0-9]+ bytes [0-9]+)?$/) $0 = "counter"
            else gsub(/(^| )counter( packets [0-9]+ bytes [0-9]+)?( |$)/, " ")
            gsub(/ *; */, "; ")
            gsub(/ *, */, ",")
            gsub(/ *\{ */, " {")
            gsub(/ *\} */, "} ")
            $1 = $1
            # nft sorts anonymous numeric sets and prints a singleton as a scalar.
            if (match($0, /\{[0-9]+(,[0-9]+)*\}/)) {
                count = split(substr($0, RSTART + 1, RLENGTH - 2), ids, ",")
                for (i = 2; i <= count; i++) {
                    uid = ids[i]
                    for (j = i; j > 1 && ids[j - 1] + 0 > uid + 0; j--) ids[j] = ids[j - 1]
                    ids[j] = uid
                }
                set = ids[1]
                for (i = 2; i <= count; i++) set = set "," ids[i]
                if (count > 1) set = "{" set "}"
                $0 = substr($0, 1, RSTART - 1) set substr($0, RSTART + RLENGTH)
            }
            print
        }
        END { if (!closed) exit 1 }
    ' "$@"
}

# Other private listeners (for example a shared Ergo) must have an explicit --allow-port rule in
# the live prerouting chain, not merely a private-looking address.
allowed_ports=$(nft -n list chain inet subspace_lockdown prerouting 2>/dev/null | awk '
    $1 == "tcp" && $2 == "dport" && / ip saddr != .* drop$/ {
        sub(/^.*dport /, ""); sub(/ ip saddr.*/, ""); gsub(/[{},]/, " ");
        for (i = 1; i <= NF; i++) if ($i ~ /^[0-9]+$/) print $i
    }')
operator_port() {
    case $1 in
        3000|3001|5432|8070|8080|8317|8484) return 0 ;;
        *) return 1 ;;
    esac
}

permitted_site_listener() {
    operator_port "$3" && return 1
    [[ $1 == tcp ]] && private_address "$2" || return 1
    if [[ -n ${private_bind:-} ]]; then
        # A site rule cannot excuse a publication or a second listener on either managed port.
        case $3 in "$private_https_port"|"$private_irc_port") return 1 ;; esac
    fi
    grep -Fxq "$3" <<<"$allowed_ports"
}

# 1. Listening sockets. SSH and network clients are exempt; service listeners need a recorded rule.
private_choice=
if [[ -f /root/fleet/answers.json ]]; then
    private_choice=$(jq -r '.privateNetwork // ""' /root/fleet/answers.json) || fail 'Could not read the private network choice.'
fi
private_bind='' private_https_port='' private_irc_port='' private_api=false private_irc=false
if [[ -n $private_choice && $private_choice != off ]]; then
    if expectations=$(python3 -B "$here/private_network.py" listeners "$private_choice") &&
            read -r private_bind private_https_port private_irc_port <<<"$expectations" &&
            python3 -B "$here/private_network.py" verify "$private_choice"; then
        pass 'Private ingress is restricted to the recorded network and the running API uses production sign-in.'
    else
        fail 'Private ingress does not match the recorded firewall policy or the API sign-in is unsafe.'
    fi
    if ! systemctl is-active --quiet subspace-private-network.service; then
        fail 'The managed private ingress service is not active.'
    fi
    if ! systemctl is-active --quiet subspace-private-network-check.timer; then
        fail 'The periodic private ingress check is not active.'
    fi
    certificate=/etc/subspace-private-network/tls.pem
    if [[ -f $certificate ]] && ! openssl x509 -in "$certificate" -noout -checkend 2592000 >/dev/null 2>&1; then
        warn 'The private ingress TLS certificate expires within 30 days or could not be read. Check or renew it.'
    fi
fi
sshd_config=$(sshd -T 2>/dev/null) || sshd_config=
# SSH may listen where sshd is configured to, and where ssh.socket listens when socket-activated.
ssh_ports=$(awk '$1 == "port" { print $2 } $1 == "listenaddress" { n = split($2, part, ":"); print part[n] }' <<<"$sshd_config")
if systemctl is-active --quiet ssh.socket 2>/dev/null; then
    ssh_ports+=$'\n'$(systemctl show -p Listen --value ssh.socket 2>/dev/null | grep -oE '[0-9]+ \(Stream\)' | cut -d' ' -f1)
fi
# The web server's TLS listeners for fleet.json's sites and OfficerCode, as the installer recorded them
# (web.LISTENERS_FILE in lib/web.py).
web_listeners=
if [[ -f /etc/subspace-fleet/web-listeners ]]; then
    web_listeners=$(cat /etc/subspace-fleet/web-listeners)
fi
listeners_ok=true
inspected=true
if ! listeners=$(ss -H -tulpn 2>/dev/null); then
    fail 'Could not inspect listening sockets.'
    listeners_ok=false
    inspected=false
fi
web_seen=
while read -r proto _state _recv _send local _peer process; do
    [[ -n $proto ]] || continue
    address=${local%:*}
    port=${local##*:}
    address=${address%\%*}; address=${address#[}; address=${address%]}
    name=$(sed -n 's/.*(("\([^"]*\)".*/\1/p' <<<"$process")
    # Every recorded site listener is reported, an overlay site's loopback one included.
    if [[ $proto == tcp && $name == caddy ]] && grep -Fxq "$address $port" <<<"$web_listeners"; then
        web_seen+="$address $port"$'\n'
        if loopback_address "$address"; then
            pass "The web server listens for an overlay site on loopback address $local."
        elif private_address "$address"; then
            pass "The web server listens for its sites on private address $local."
        else
            fail "The web server listens for its sites on non-private address $local."
            listeners_ok=false
        fi
        continue
    fi
    loopback_address "$address" && continue
    case "$proto:$port:$name" in
        tcp:*:sshd|tcp:*:systemd)
            grep -Fxq "$port" <<<"${ssh_ports:-22}" && continue ;;  # Includes socket-activated SSH.
        udp:68:*|udp:546:*) continue ;;                  # DHCP clients
        *:*:tailscaled|*:*:cloudflared) continue ;;      # ZTNA agents
    esac
    if [[ -n $private_bind && $address == "$private_bind" && $proto == tcp && $name == haproxy ]]; then
        case $port in
            "$private_https_port") private_api=true; continue ;;
            "$private_irc_port") private_irc=true; continue ;;
        esac
    fi
    if [[ $address == '*' || $address == 0.0.0.0 || $address == '::' ]]; then
        fail "$name listens on every interface ($proto $local). Bind it to 127.0.0.1."
        listeners_ok=false
    elif permitted_site_listener "$proto" "$address" "$port"; then
        warn "$name listens on explicitly permitted private address $proto $local. Check your site's network policy."
    else
        fail "$name has an unexpected non-loopback listener ($proto $local)."
        listeners_ok=false
    fi
done <<<"$listeners"
# A recorded listener the web server does not hold: its site is down, or another process may take its port.
if "$inspected"; then
    while read -r recorded; do
        [[ -n $recorded ]] || continue
        if ! grep -Fxq "$recorded" <<<"$web_seen"; then
            fail "The web server does not listen on its recorded site address ${recorded% *} port ${recorded##* }."
            listeners_ok=false
        fi
    done <<<"$web_listeners"
fi
if [[ -n $private_bind ]] && { ! "$private_api" || ! "$private_irc"; }; then
    fail 'Expected both the HTTPS and TLS IRC proxy listeners on the recorded private address.'
    listeners_ok=false
fi
"$listeners_ok" && pass 'Services listen only on loopback or their expected restricted addresses.'

# 2. Lockdown firewall.
if ruleset=$(nft list table inet subspace_lockdown 2>/dev/null); then
    if grep -q 'policy drop' <<<"$ruleset"; then
        pass 'Lockdown firewall is loaded and drops unsolicited inbound traffic.'
    else
        fail 'Lockdown firewall table exists but does not drop inbound traffic.'
    fi
else
    ruleset=
    fail 'Lockdown firewall is not loaded. Run: sudo subspace-setup lockdown apply --operator <your-login>'
fi
if [[ -f /etc/subspace-lockdown/pending.nft ]]; then
    warn "Lockdown change $(cat /etc/subspace-lockdown/pending.id 2>/dev/null) is pending. Confirm it from a new SSH session: sudo subspace-setup lockdown confirm"
fi
if [[ ! -f /etc/subspace-lockdown/rules.nft ]] || ! systemctl is-enabled --quiet subspace-lockdown.service 2>/dev/null; then
    warn 'Lockdown is not confirmed, so the firewall is not loaded at boot.'
fi
# Agent isolation: operator-only ports and the cloud metadata service (never rolled back).
isolation=$(nft -n list table inet subspace_isolation 2>/dev/null) || isolation=
if [[ -n $isolation ]] &&
        metadata_uids=$(python3 -B "$here/../lib/network.py" metadata-uids <<<"$isolation"); then
    allowed='' agents=''
    read -r -a metadata_users <<<"$metadata_uids"
    for uid in "${metadata_users[@]}"; do
        uid=$(getent passwd "$uid" | cut -d: -f1 || echo "$uid")
        allowed+="${allowed:+, }$uid"
        # Agents run as ss-<member>; only Stargate's shared gateway user may be exempt.
        if [[ $uid == ss-* && $uid != ss-fleet-gateway ]]; then agents+=" $uid"; fi
    done
    if [[ -n $agents ]] && grep -Eqs '"keyVault": *"[^"]+"' /root/fleet/answers.json; then
        fail "Agent user(s)$agents can reach the cloud metadata service and so the VM's Key Vault identity."
    elif [[ -n $agents ]]; then
        warn "Agent user(s)$agents can reach the cloud metadata service (allowed: $allowed)."
    else
        pass "Only these users can reach the cloud metadata service: $allowed."
    fi
elif grep -Eqs '"keyVault": *"[^"]+"' /root/fleet/answers.json; then
    fail 'Cloud metadata protection is missing or incomplete. Re-run setup to protect the VM managed identity.'
else
    warn 'Cloud metadata protection is missing or incomplete. A cloud identity on this VM may be available to agents.'
fi
if [[ -f /etc/subspace-fleet/fleet.json ]]; then
    fleet_table=$(nft list table inet subspace_fleet 2>/dev/null) || fleet_table=
    if grep -Eq '^[[:blank:]]*flags[[:blank:]]+([^,]+,[[:blank:]]*)*dormant([[:blank:]]*,|[[:blank:]]*$)' <<<"$fleet_table"; then
        fail 'Fleet service firewall table is dormant. Re-run the installer.'
    elif ! fleet_output=$(firewall_output_chain <<<"$fleet_table") ||
            [[ $fleet_output != 'type filter hook output '* ]]; then
        fail 'Fleet service firewall output chain is not loaded. Re-run the installer.'
    elif [[ ! -r /etc/subspace-fleet/units ]]; then
        fail 'Could not read the fleet service list for the engine firewall audit.'
    elif ! fleet_policy=$(firewall_output_chain /etc/subspace-fleet/firewall.nft 2>/dev/null); then
        fail 'Could not read the output chain in the generated fleet firewall policy. Re-run the installer.'
    elif [[ $fleet_output != "$fleet_policy" ]]; then
        fail 'Fleet service firewall output chain differs from the generated policy. Re-run the installer.'
    else
        pass 'Fleet service firewall output chain matches the generated policy.'
        uid_reject='([0-9]+|\{[0-9]+(,[0-9]+)+\}) reject with tcp reset'
        while IFS= read -r unit; do
            [[ $unit == subspace-fleet-engine-*.service ]] || continue
            engine=${unit#subspace-fleet-}
            engine=${engine%.service}
            if ! port=$(jq -er '.port | numbers' "/etc/subspace-fleet/$engine.json" 2>/dev/null) ||
                    [[ ! $port =~ ^[0-9]+$ ]]; then
                fail "Could not read the port for $unit. Re-run the installer."
                continue
            fi
            for destination in 'ip daddr 127.0.0.1' 'ip6 daddr ::1'; do
                rule="oifname \"lo\" $destination tcp dport $port meta skuid != "
                if [[ ! $fleet_policy =~ (^|$'\n')"$rule"$uid_reject($'\n'|$) ]]; then
                    fail "Loopback firewall rule for $unit (TCP port $port, $destination) is missing from the generated policy. Re-run the installer."
                fi
            done
        done < /etc/subspace-fleet/units
    fi
    hook=$(nft -n list chain inet subspace_fleet private_egress 2>/dev/null) || hook=
    egress=$(nft -n list chain inet subspace_fleet officer_destinations 2>/dev/null) || egress=
    egress_users=$(sed -nE 's/.*skuid *(\{ *)?([0-9, ]+)( *\})? jump officer_destinations.*/\2/p' <<<"$hook" | tr ',' ' ')
    if ! grep -q 'type filter hook output' <<<"$hook" ||
          ! grep -Eq 'ip daddr \{ 10\.0\.0\.0/8, 100\.64\.0\.0/10, 169\.254\.0\.0/16, 172\.16\.0\.0/12, 192\.168\.0\.0/16 \} reject' <<<"$egress" ||
          ! grep -Eq 'ip6 daddr \{ fc00::/7, fe80::/10 \} reject' <<<"$egress"; then
        fail 'Officer private network egress rules are missing. Re-run the installer.'
    elif officers=$(jq -er '(.rearAdmiral, .captains[]) | .id' /etc/subspace-fleet/fleet.json); then
        egress_missing=()
        while read -r person; do
            if ! uid=$(id -u -- "ss-$person" 2>/dev/null) || ! grep -qw "$uid" <<<"$egress_users"; then
                egress_missing+=("$person")
            fi
        done <<<"$officers"
        if (( ${#egress_missing[@]} )); then
            fail "Private egress restrictions are missing for: ${egress_missing[*]}."
        else
            pass 'Private network egress is restricted for each officer.'
        fi
    else
        fail 'Could not read the officer roster for the private egress audit.'
    fi
fi

# 3. SSH daemon.
if [[ -n $sshd_config ]]; then
    check_sshd() {
        local key=$1 want=$2 label=$3 value
        value=$(awk -v key="$key" '$1 == key { print $2; exit }' <<<"$sshd_config")
        if [[ $value == "$want" ]]; then pass "$label"; else fail "$label (sshd has $key ${value:-unset})"; fi
    }
    check_sshd passwordauthentication no 'SSH refuses passwords.'
    check_sshd kbdinteractiveauthentication no 'SSH refuses keyboard-interactive logins.'
    check_sshd permitrootlogin no 'SSH refuses root logins.'
    if grep -q '^allowusers ' <<<"$sshd_config"; then
        pass "SSH admits only: $(awk '$1 == "allowusers" { $1 = ""; print }' <<<"$sshd_config" | xargs)."
    else
        warn 'SSH has no AllowUsers list. Lockdown sets one to your operator login.'
    fi
    if grep -q '^allowtcpforwarding \(yes\|all\|remote\)' <<<"$sshd_config"; then
        warn 'SSH allows remote port forwarding. Lockdown limits it to local forwarding.'
    fi
else
    warn 'Could not read the effective sshd configuration.'
fi

# 4. Docker port publications can exist without a userspace listening socket (kernel DNAT).
if command -v docker >/dev/null && docker info >/dev/null 2>&1; then
    if ids=$(docker ps --quiet); then
        containers=()
        if [[ -n $ids ]]; then mapfile -t containers <<<"$ids"; fi
        if (( ${#containers[@]} )); then
            if published=$(docker inspect --format '{{json .NetworkSettings.Ports}}' "${containers[@]}" |
                jq -r '(. // {}) | to_entries[] | .key as $backend | .value[]? |
                    [(.HostIp | if . == null or . == "" then "*" else . end), .HostPort, $backend] | @tsv'); then
                while IFS=$'\t' read -r address port backend; do
                    [[ -n $address ]] || continue
                    if [[ -z $port || -z $backend ]]; then
                        fail 'Docker returned an incomplete port publication.'
                        continue
                    fi
                    loopback_address "$address" && continue
                    if ! operator_port "${backend%/*}" && permitted_site_listener "${backend##*/}" "$address" "$port"; then
                        continue
                    fi
                    fail "Container has an unexpected port publication: [$address]:$port -> $backend"
                done <<<"$published"
            else
                fail 'Could not inspect published container ports.'
            fi
        fi
    else
        fail 'Could not inspect published container ports.'
    fi
fi

# 5. Secret files.
secrets_ok=true
check_private() {
    local path=$1 mode owner
    [[ -e $path ]] || return 0
    mode=$(stat -c %a -- "$path")
    owner=$(stat -c %U -- "$path")
    if [[ $owner != root ]] || (( 8#$mode & 8#077 )); then
        fail "$path is $owner mode $mode; it must be root-owned and private."
        secrets_ok=false
    fi
}
check_private /root/fleet
for path in /root/fleet/*.json /root/fleet/*.env /root/fleet/*.yaml /root/irc /root/irc/*.json \
    /root/fleet/private-network/*.pem /etc/subspace-private-network/tls.pem \
    /etc/subspace-fleet/secrets.json /etc/subspace-fleet/extra-secrets.json; do
    check_private "$path"
done
"$secrets_ok" && pass 'Fleet secrets are root-only.'

# 6. Development sign-in must stay away from the agents.
if grep -qs '^ENABLE_DEV_AUTH=true' /root/fleet/api.env; then
    # nft prints one port as "dport 3000" and several as "dport { 3000, 5432 }".
    if grep -Eq 'dport (\{ )?([0-9]+, )*3000[ ,}].*skuid' <<<"$isolation$ruleset"; then
        pass 'The development-sign-in API on port 3000 is limited to root and your operator login.'
    else
        fail 'Development sign-in is on but agents can reach the API. Re-run the installer, which isolates port 3000.'
    fi
    warn 'Development sign-in is on: anyone who reaches the API can act as its administrator. Keep it single-operator or switch to WorkOS or Entra.'
fi

# 6b. The agent listener is the agents' only way into the API: its own port, without sign-in or admin routes.
agent_port=$(sed -n 's/^AGENT_PORT=\([0-9][0-9]*\)$/\1/p' /root/fleet/api.env 2>/dev/null | tail -n 1)
if [[ -n $agent_port ]]; then
    if [[ $agent_port == 3000 || $agent_port == 5432 ]]; then
        fail "The API's agent listener shares port $agent_port with an operator-only service. Set AGENT_PORT in /root/fleet/api.env to its own port."
    else
        # An invalid body: a served sign-in route answers 400 without signing anyone in; the agent listener has none.
        status=$(curl -s -o /dev/null -m 5 -w '%{http_code}' -X POST -H 'Content-Type: application/json' \
            --data '{"email":1}' "http://127.0.0.1:$agent_port/api/v1/auth/dev/token" 2>/dev/null)
        # Like port 3000: only root, the operator and the officers' users (allowed before this rule) may reach it.
        if grep -Eq "dport (\{ )?([0-9]+, )*${agent_port}[ ,}].*skuid" <<<"$isolation$ruleset"; then
            pass "The agent listener on port $agent_port is limited to root, your operator login and the officers."
        else
            fail "Every local user can reach the agent listener on port $agent_port and act as any agent. Re-run the installer, which limits it to the officers."
        fi
        case $status in
            404) pass "Agents reach the API only on its agent listener (port $agent_port), which serves no sign-in route." ;;
            000) warn "The API's agent listener on port $agent_port did not answer. Is the API running?" ;;
            *) fail "Port $agent_port answers the development sign-in route (HTTP $status), so agents could sign in as anyone. Check AGENT_PORT and PORT in /root/fleet/api.env." ;;
        esac
    fi
fi

# 7. Public addresses.
public=
while read -r _ _ family address _; do
    address=${address%/*}
    if [[ $family == inet ]] && ! private_address "$address"; then public+=" $address"; fi
    if [[ $family == inet6 && $address == [23]* ]]; then public+=" $address"; fi
done < <(ip -o addr show scope global 2>/dev/null)
azure_ip=$(curl -fsS -m 2 -H Metadata:true \
    'http://169.254.169.254/metadata/instance/network/interface/0/ipv4/ipAddress/0/publicIpAddress?api-version=2021-02-01&format=text' 2>/dev/null || true)
[[ -n $azure_ip ]] && public+=" $azure_ip (Azure public IP)"
if [[ -n $public ]]; then
    warn "This VM has a public address:$public. Its cloud firewall must block all inbound traffic you have not chosen; prefer Tailscale or Cloudflare Tunnel and no public SSH."
else
    pass 'No public address found on this VM.'
fi

# 8. Security updates.
if systemctl is-enabled --quiet unattended-upgrades.service 2>/dev/null; then
    pass 'Unattended security upgrades are enabled.'
else
    warn 'Unattended security upgrades are off. Enable them: sudo apt-get install unattended-upgrades'
fi

# 9. The Chief Engineer's passwordless sudo: its own drop-in, exactly as the installer writes it, and only while
# it is enabled in the installed definition and its service is installed; then, separately, whether the Engineer
# can run one harmless command through sudo without a password. The AUDIT_SUDOERS variables are for tests.
sudoers=${AUDIT_SUDOERS:-/etc/sudoers}
sudoers_d=${AUDIT_SUDOERS_D:-/etc/sudoers.d}
sudoers_owner=${AUDIT_SUDOERS_OWNER:-root:root}
engineer_sudoers=$sudoers_d/ss-fleet-engineer
engineer_rule='ss-fleet-engineer ALL=(ALL:ALL) NOPASSWD: ALL'
engineer_includedir="^[@#]includedir[[:blank:]]+$(printf '%s' "$sudoers_d" | sed 's/[][\.^$*+?(){}|]/\\&/g')/?[[:blank:]]*\$"
engineer_installed=false
if jq -e '.engineer.enabled == true' /etc/subspace-fleet/fleet.json >/dev/null 2>&1; then
    if unit_file=$(systemctl show --property=FragmentPath --value subspace-fleet-engineer.service) && [[ -f $unit_file ]]; then
        engineer_installed=true
    else
        fail 'The Chief Engineer systemd service file is missing.'
    fi
fi
if "$engineer_installed"; then
    pass 'The Chief Engineer has an installed systemd service file.'
    if [[ ! -e $engineer_sudoers && ! -L $engineer_sudoers ]]; then
        fail "The Chief Engineer sudo rule is missing: $engineer_sudoers."
    elif [[ -L $engineer_sudoers || $(stat -c '%U:%G %a' "$engineer_sudoers") != "$sudoers_owner 440" ]] ||
            ! cmp -s <(printf '%s\n' "$engineer_rule") "$engineer_sudoers"; then
        fail "$engineer_sudoers differs from the installer's rule. Re-run the installer to restore it."
    elif ! grep -Eq "$engineer_includedir" "$sudoers"; then
        fail "$sudoers does not include $sudoers_d, so sudo never reads $engineer_sudoers."
    else
        pass "$engineer_sudoers is the installer's rule, in a directory $sudoers includes."
    fi
    if runuser -u ss-fleet-engineer -- sudo -n /bin/true >/dev/null 2>&1; then
        pass 'ss-fleet-engineer runs a command through sudo without a password (sudo -n /bin/true).'
    else
        fail 'ss-fleet-engineer cannot run sudo -n /bin/true without a password. A later sudoers rule may override its drop-in.'
    fi
elif [[ -e $engineer_sudoers || -L $engineer_sudoers ]]; then
    fail "$engineer_sudoers grants passwordless sudo, but the Chief Engineer is off or uninstalled. Remove it or re-run the installer."
fi
for leftover in "$sudoers_d"/.ss-fleet-engineer.*; do
    [[ -e $leftover ]] && warn "$leftover is left over from an interrupted install. Remove it."
done

if (( failures )); then
    printf '\n%d check(s) FAILED. Fix them before using this VM.\n' "$failures"
    exit 1
fi
printf '\nNo failures.\n'
