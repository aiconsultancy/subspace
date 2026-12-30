#!/usr/bin/env bash
# Subspace installer for macOS and Linux. On Windows, use install.ps1.
#
# A fleet is one private Linux VM: Stargate, the rear admiral and the captains
# (one Linux user and tmux session each), CLIProxyAPI, Ergo IRC and the
# Subspace API. This script creates the VM (or connects to yours), copies the
# installer onto it, runs `subspace-setup` there, locks the VM down, and
# connects the desktop app to it through an SSH tunnel.
#
# Read INSTALL.md first. Coding agents: INSTALL.md tells you what to ask the
# user and which flags to pass.
#
# Usage: ./install.sh [COMMAND] [OPTIONS] [FLEET OPTIONS]
#
# Commands:
#   install       create or connect a VM and set up a fleet on it (default)
#   irc-server    create or connect a host and run a shared IRC server on it
#   headscale     configure a dedicated Ubuntu VM as a Headscale coordinator
#   headscale-router  connect a private host as a Headscale fleet router
#   headscale-qr  show a QR code for the Headscale coordinator URL
#   tunnel        forward the fleet's ports to 127.0.0.1 here (--background to detach)
#   providers     show the model provider accounts; `providers login P` signs
#                 one in (codex-device, codex, claude, ...). Agents need one.
#   skills        install Subspace skills and the API's MCP server into your local
#                 agents' user profiles (--agents claude,claude-desktop,codex,opencode
#                 --name YOU; --opencode-mcp-apps turns on OpenCode's experimental views)
#   desktop       write the desktop app's IRC connection for this fleet
#   ssh           open a shell on the VM, or run a command: ./install.sh ssh -- uptime
#   status        show the VM, the fleet and its services
#   audit         run the privacy audit on the VM
#   stop | start  stop or start a local VM
#   destroy       delete a local VM and its saved credentials (asks first)
#
# Options:
#   --local              create a local VM: Lima with Apple Virtualization on
#                        macOS, Lima with QEMU/KVM on Linux
#   --local-demo         seed a one-VM demo with private Headscale and owner pairing
#   --remote USER@HOST   use an existing Ubuntu 24.04 or Debian 12 VM over SSH
#   --target NAME        this installer's name for the VM (default subspace-fleet,
#                        or subspace-irc for irc-server)
#   --identity FILE      SSH private key for --remote
#   --ssh-port N         SSH port for --remote (default 22)
#   --host-key SHA256:…  expected SSH host key fingerprint for --remote
#   --ssh-proxy CMD      SSH ProxyCommand for --remote, for example
#                        "cloudflared access ssh --hostname %h"
#   --cpus N --memory GIB --disk GIB   local VM size (default 4, 8, 60)
#   --install-deps       allow installing Lima (and QEMU on Linux) without asking
#   --irc-server NAME    use the shared IRC server set up with
#                        `./install.sh irc-server --target NAME`
#   --api-target NAME    for a further fleet: skip this VM's Subspace API and
#                        register the fleet with the API on fleet NAME instead
#   --database-url-file FILE  run this VM's Subspace API against an existing
#                        PostgreSQL: a private (chmod 600) file on this machine
#                        holding its postgresql://...?sslmode=verify-full URL,
#                        copied to the VM as root's; add --migrate to migrate it
#   --database-ca-file FILE   that server's CA certificate (PEM), when the
#                        VM does not already trust it
#   --irc-operator-password-file FILE  with --irc-operator NAME: a private
#                        (chmod 600) file holding a remote IRC server's operator
#                        password, so setup registers the officers' certificate
#                        accounts itself; removed from the VM after the run
#   --irc-operator-account-password-file FILE  with --irc-operator-account
#                        NAME: the same for the IRC account the operator's
#                        connection signs in to first (servers with require-sasl)
#   --api-enrolment-token-file FILE  with --api-url URL (a Subspace API on
#                        another host): a private (chmod 600) file holding the
#                        fleet's enrolment token; removed from the VM after the run
#   --fleet-console ID   (desktop) the Board ID of the Fleet Console web Space
#                        (default fleet-console, the one built into Subspace)
#   --agentsview-url URL (desktop) save the fleet's AgentsView address
#   --agentsview-key-file FILE  (desktop) read its API key from a private file
#   --agentsview-clear-key      (desktop) remove the saved key
#   --yes                never prompt; fail when an answer is missing
#   --background         (tunnel) run the tunnel in the background
#   -h, --help           show this help and the fleet options
#
# Every other option is passed to subspace-setup on the VM, for example
#   --name "Example Fleet" --rear-admiral Atlas --captains Ouzel,Vireo
#   --universe space|movies|business (desktop presentation and setup names)
#   --admin admiral --demo | --no-demo --crew-claude 2 --crew-codex 2
#   --repositories https://github.com/example/project.git
#   --agentsview | --no-agentsview (default on)
#   --agentsview-database-url-file FILE  private writer URL on the shared PostgreSQL server
#   --agentsview-reader-url-file FILE    private SELECT-only URL on the same AgentsView database
#   --fleet-audit | --no-fleet-audit (default on for new local IRC installs)
#   --agent-dispatch | --no-agent-dispatch (default off)
#   --incident-monitoring-config FILE|off [--incident-monitoring-secrets FILE]
#   --assignment-requests | --no-assignment-requests (default on with agent dispatch)
#   --ready-for-agents-offers | --no-ready-for-agents-offers (default on with agent dispatch)
#   --mockup-previews | --no-mockup-previews (default on)
#   --preview-backend caddy|cloudflare (default caddy)
#   --preview-cloudflare-credentials-file FILE   private Cloudflare publisher credentials
#   --impeccable | --no-impeccable (default on); --preview-url HTTP_OR_HTTPS_ORIGIN|tunnel
#   --usage-guard | --no-usage-guard (default on)
#   --usage-guard-warning | --usage-guard-cutoff [PROVIDER=]PERCENT
#   --toolchains derive|none|node@24,pnpm@9.12.3 --system-packages zsh,clang
#   --access ssh|tailscale|cloudflare --ssh-from 203.0.113.7/32
#   --private-network NAME,INTERFACE,ADDRESS,CLIENT-CIDR (or off; see docs/private-access.md)
#   --accept-officer-tracker-access-loss (acknowledge the loss of officers' local tracker access)
# Run `./install.sh --help` to see them all.

# on_target changes $state only inside its own subshell.
# shellcheck disable=SC2031
set -euo pipefail
umask 077

root=$(cd "$(dirname "$0")" && pwd)
home=${SUBSPACE_HOME:-$HOME/.subspace}

command=install
mode=
target=
remote=
identity=
ssh_port=22
host_key=
ssh_proxy=
cpus=4
memory=8
disk=60
install_deps=false
irc_target=
api_target=
database_url_file=
database_ca_file=
irc_operator_password_file=
irc_operator_account_password_file=
api_enrolment_token_file=
fleet_console=fleet-console
agentsview_url=
agentsview_database_url_file=
agentsview_reader_url_file=
agentsview_key_file=
agentsview_clear_key=0
assume_yes=false
background=false
local_demo=false
hosted=false  # The fleet's Subspace API is on another host (--api-url), not a saved shared target (do_install).
# The resolved IRC binding, with its source and disposition. Only a used route has its readiness checked.
irc_route=()
readonly irc_name=0 irc_host=1 irc_port=2 irc_source=3 irc_use=4 irc_seeds=5 irc_self_signed=6 irc_legacy=7
passthrough=()
upload=  # This run's private upload directory on the VM (open_upload), removed when the run ends.
keep_upload=false  # Retain the upload until the outcome table authorises deletion.
payload_scratch=  # The payload as packed here for this run (run_setup_upload), removed once spooled or when the run ends.
setup_results=  # This run's private copy of setup's results here (receive_setup_results).
demo_port_reservation=  # Only this invocation's new port; keep it if Headscale may have used it.
demo_port_may_be_used=false

die() { printf 'install: %s\n' "$*" >&2; exit 1; }
say() { printf '==> %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
interactive() { [ "$assume_yes" = false ] && [ -t 0 ] && [ -t 1 ]; }

confirm() {
    # confirm "question" -> 0 for yes. Non-interactive runs answer no.
    local answer
    interactive || return 1
    printf '%s [y/N] ' "$1"
    read -r answer || return 1
    case $answer in [yY]|[yY][eE][sS]) return 0 ;; *) return 1 ;; esac
}

usage() {
    awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"
}

# Arguments ------------------------------------------------------------------

case ${1:-} in
    preview-cloudflare)
        shift
        exec python3 -B "$root/subspace-installer/lib/cloudflare_previews.py" "$@" ;;
    headscale|headscale-router)
        command=$1; shift
        exec bash "$root/subspace-installer/vm/$command.sh" "$@" ;;
    headscale-qr)
        shift
        exec bash "$root/subspace-installer/lib/headscale-qr.sh" "$@" ;;
    install|irc-server|tunnel|providers|skills|desktop|ssh|status|audit|stop|start|destroy) command=$1; shift ;;
esac
while [ $# -gt 0 ]; do
    if [ "$command" = ssh ] && [ "$1" = -- ]; then
        # The remote command is not the installer's: everything from -- goes to ssh unchanged.
        passthrough+=("$@"); break
    fi
    case $1 in
        --local) mode=local; shift ;;
        --local-demo) local_demo=true; shift ;;
        --remote) mode=remote; remote=${2:?--remote needs USER@HOST}; shift 2 ;;
        --target) target=${2:?}; shift 2 ;;
        --identity) identity=${2:?}; shift 2 ;;
        --ssh-port) ssh_port=${2:?}; shift 2 ;;
        --host-key) host_key=${2:?}; shift 2 ;;
        --ssh-proxy) ssh_proxy=${2:?}; shift 2 ;;
        --cpus) cpus=${2:?}; shift 2 ;;
        --memory) memory=${2:?}; shift 2 ;;
        --disk) disk=${2:?}; shift 2 ;;
        --install-deps) install_deps=true; shift ;;
        --irc-server) irc_target=${2:?}; shift 2 ;;
        --api-target) api_target=${2:?}; shift 2 ;;
        --preview-cloudflare-credentials-file) preview_cloudflare_credentials_file=${2:?}; shift 2 ;;
        --database-url-file) database_url_file=${2:?}; shift 2 ;;
        --database-ca-file) database_ca_file=${2:?}; shift 2 ;;
        --irc-operator-password-file) irc_operator_password_file=${2:?}; shift 2 ;;
        --irc-operator-account-password-file) irc_operator_account_password_file=${2:?}; shift 2 ;;
        --api-enrolment-token-file) api_enrolment_token_file=${2:?}; shift 2 ;;
        --fleet-console) fleet_console=${2:?}; shift 2 ;;
        --agentsview-database-url-file)
            [ "$#" -ge 2 ] || die "--agentsview-database-url-file needs a file or an empty value."
            agentsview_database_url_file=$2
            if [ -z "$2" ]; then passthrough+=(--agentsview-database-url-file=); fi
            shift 2 ;;
        --agentsview-reader-url-file) agentsview_reader_url_file=${2:?}; shift 2 ;;
        --agentsview-url) agentsview_url=${2:?--agentsview-url needs an address}; shift 2 ;;
        --agentsview-key-file) agentsview_key_file=${2:?--agentsview-key-file needs a path}; shift 2 ;;
        --agentsview-clear-key) agentsview_clear_key=1; shift ;;
        --yes|-y) assume_yes=true; shift ;;
        --background) background=true; shift ;;
        -h|--help)
            usage
            if [ -f "$root/subspace-installer/vm/fleet_setup.py" ] && command -v python3 >/dev/null 2>&1; then
                printf '\nFleet options (passed to subspace-setup on the VM):\n'
                python3 -B "$root/subspace-installer/vm/fleet_setup.py" --help 2>/dev/null | sed -n '/^opt/,$p' || true
            fi
            exit 0 ;;
        *) passthrough+=("$1"); shift ;;
    esac
done
if [ -n "$agentsview_url$agentsview_key_file" ] || [ "$agentsview_clear_key" = 1 ]; then
    [ "$command" = desktop ] || die "AgentsView options go with the desktop command."
    [ -n "$agentsview_url" ] || die "AgentsView key options go with --agentsview-url."
    [ -z "$agentsview_key_file" ] || [ "$agentsview_clear_key" = 0 ] ||
        die "Choose either --agentsview-key-file or --agentsview-clear-key."
fi
requested_target=$target
if [ -z "$target" ]; then
    if [ "$command" = irc-server ]; then target=subspace-irc; else target=subspace-fleet; fi
fi
for value in "$target" "$irc_target" "$api_target"; do
    case $value in
        *[!a-z0-9-]*|-*) die "Target names must be lower-case letters, digits and hyphens." ;;
    esac
done
[ -n "$target" ] || die "--target must be lower-case letters, digits and hyphens."
for value in "$cpus" "$memory" "$disk" "$ssh_port"; do
    case $value in *[!0-9]*|'') die "VM size and SSH port must be whole numbers." ;; esac
done
state=$home/targets/$target

# Platform -------------------------------------------------------------------

os=$(uname -s)
arch=$(uname -m)
case $os in
    Darwin) vm_type=vz ;;
    Linux)
        vm_type=qemu
        if grep -qi microsoft /proc/version 2>/dev/null; then
            die "This is WSL. Run install.ps1 from PowerShell on Windows instead, or use --remote with a VM elsewhere."
        fi ;;
    MINGW*|MSYS*|CYGWIN*) die "On Windows, run install.ps1 from PowerShell." ;;
    *) die "Unsupported system $os." ;;
esac

# SSH to the target ----------------------------------------------------------

load_target() {
    [ -f "$state/target.env" ] || die "No target '$target'. Run ./install.sh --local or --remote USER@HOST first."
    # shellcheck disable=SC1091
    . "$state/target.env"
}

ssh_opts() {
    # Prints nothing; sets the global ssh_args array for the saved target.
    if [ "$KIND" = lima ]; then
        ssh_args=(-F "$HOME/.lima/$VM/ssh.config" "lima-$VM")
    else
        ssh_args=(-F "$state/ssh_config" subspace-target)
    fi
}

file_mode() {
    # file_mode FILE: its permission bits, in octal.
    if [ "$os" = Darwin ]; then stat -f %Lp "$1"; else stat -c %a "$1"; fi
}

upload_input() {
    # upload_input OPTION FILE: spool FILE, readable and private to you (a CA certificate need not be), over SSH's
    # standard input to this run's upload as $upload/OPTION, and pass setup --OPTION with that copy. Setup imports
    # only the options in UPLOAD_OPTIONS (subspace-installer/vm/host_upload.py).
    local option=$1 file=$2
    [ -f "$file" ] && [ -r "$file" ] || die "Cannot read --$option $file."
    case $option in
        irc-ca|database-ca-file) ;;
        *) case $(file_mode "$file") in
               [0-7]00) ;;
               *) die "--$option $file must be private to you: chmod 600 it." ;;
           esac ;;
    esac
    vm sudo -n sh -c "'umask 077; cat > $upload/$option'" < "$file" || die "Could not copy --$option to the VM."
    passthrough+=("--$option" "$upload/$option")
}

valid_upload() { local LC_ALL=C; [[ $1 =~ ^/root/subspace-setup-run\.[A-Za-z0-9]{8}$ ]]; }

remove_upload() {
    # Remove this run's upload from the VM, once, as soon as setup's results are read and on any exit.
    valid_upload "$upload" || return 0
    if "$keep_upload"; then retain_upload; return 0; fi
    local path=$upload
    upload=
    vm sudo -n rm -rf -- "$path" 2>/dev/null ||
        note "Remove $path on the VM by hand: it holds this run's copies, such as the IRC operator's password."
}

retain_upload() {
    [ -n "$upload" ] || return 0
    note "Kept $upload on the VM: it holds this run's private inputs. Remove it once the VM is reachable and setup has stopped."
    upload=
}

cleanup_setup_run() {
    if [ -n "$demo_port_reservation" ] && ! "$demo_port_may_be_used"; then
        rm -f -- "$demo_port_reservation" || note 'Could not discard the unused local demo port reservation.'
    fi
    remove_upload
    if [ -n "$payload_scratch" ]; then rm -rf -- "$payload_scratch"; fi
    if [ -n "$setup_results" ]; then rm -rf -- "$setup_results"; fi
}

lock_target() {
    # lock_target FD [-n]: both flock variants lock the open description held by this shell.
    local fd=$1
    shift
    if command -v flock >/dev/null 2>&1; then
        flock "$@" "$fd"
    else
        perl -MFcntl=:flock -e 'open(my $f, ">&=", $ARGV[0]) or exit 2; exit(flock($f, LOCK_EX | ($ARGV[1] ? LOCK_NB : 0)) ? 0 : 1)' \
            "$fd" "${1:+1}"
    fi
}

take_target_locks() {
    # take_target_locks NAME...: the run's targets (primary, shared IRC, shared API, at most three), each locked in
    # name order on descriptors 8, 7 and 6 until this installer exits. Each lock lives in ~/.subspace/locks, outside
    # the target's own folder, which destroy deletes, and taking one creates no target folder.
    local name lock ordered fd=8
    for name; do case $name in *[!a-z0-9-]*|-*) die 'Invalid saved target name.' ;; esac; done
    ordered=$(printf '%s\n' "$@" | LC_ALL=C sort -u) || die 'Could not order the setup target locks.'
    { mkdir -p "$home/locks" && chmod 700 "$home" "$home/locks"; } || die "Could not create $home/locks."
    while IFS= read -r name; do
        [ -n "$name" ] || continue
        lock=$home/locks/$name.lock
        case $fd in
            8) exec 8>>"$lock" ;;
            7) exec 7>>"$lock" ;;
            6) exec 6>>"$lock" ;;
            *) die 'Too many targets for one setup run.' ;;
        esac || die "Could not open $lock."
        if ! lock_target "$fd" -n; then
            say "Waiting for another installer run against target '$name' to finish."
            lock_target "$fd" || die "Could not lock target '$name'."
        fi
        fd=$((fd - 1))
    done <<< "$ordered"
}

# No process that may outlive this installer (an ssh control master, Lima's host agent) is given a target lock.
ssh() { command ssh "$@" 6>&- 7>&- 8>&-; }
limactl() { command limactl "$@" 6>&- 7>&- 8>&-; }

saved_route() {
    # saved_route FILE: a target saved as a name only (api-target), or nothing.
    [ -f "$state/$1" ] || return 0
    cat -- "$state/$1" || die "Could not read $state/$1."
}

lock_routed_targets() {
    # lock_routed_targets [saved-api] [installing]: lock this target and its routes, the shared IRC server and Subspace
    # API targets, in name order (take_target_locks). A route given on the command line is used as it is; one an
    # earlier run saved (irc-target, and with saved-api api-target) is read only under the primary lock, and if it is
    # not the set held, the whole set is taken again in order and read again, before either secondary target is read
    # or anything live is done. installing resolves the IRC route for an install (resolve_irc_route). Sets irc_route
    # and api_target.
    local use_saved_api=false installing=false mode name host port extra endpoint api held_irc=$irc_target held_api=$api_target
    for mode; do
        case $mode in
            saved-api) use_saved_api=true ;;
            installing) installing=true ;;
            *) die "Invalid route lock mode $mode." ;;
        esac
    done
    while :; do
        take_target_locks "$target" "$held_irc" "$held_api"
        name=$irc_target host='' port='' api=$api_target
        if [ -z "$name" ] && [ -f "$state/irc-target" ]; then
            {
                IFS= read -r name || die 'Could not read the saved IRC binding.'
                if IFS= read -r host; then
                    IFS= read -r port || die 'Invalid saved IRC binding.'
                    if IFS= read -r extra || [ -n "$extra" ]; then die 'Invalid saved IRC binding.'; fi
                    endpoint=$(irc_endpoint "$host" "$port") || die 'Invalid saved IRC endpoint.'
                    host=${endpoint% *} port=${endpoint#* }
                elif [ -n "$host" ]; then
                    die 'Invalid saved IRC binding.'  # Not a complete third line, nor a legacy name only.
                fi
            } < "$state/irc-target" || die 'Could not read the saved IRC binding.'
            [[ $name =~ ^[a-z0-9][a-z0-9-]*$ ]] || die 'Invalid saved IRC target.'
        fi
        if [ -z "$api" ] && "$use_saved_api"; then api=$(saved_route api-target) || exit 1; fi
        if [ "$name" = "$held_irc" ] && [ "$api" = "$held_api" ]; then
            api_target=$api
            resolve_irc_route "$installing" "$name" "$host" "$port"
            return
        fi
        exec 6>&- 7>&- 8>&-
        held_irc=$name held_api=$api
    done
}

irc_endpoint() {
    # irc_endpoint HOST PORT: "HOST PORT" as setup accepts them (fleet_setup.py): the DNS name in lower case, the port
    # as an integer (06697 is 6697). Fails for a spelling setup would refuse.
    local host port=$2
    host=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
    [[ $host =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ && $host == *.* && $port =~ ^[0-9]+$ ]] || return 1
    port=${port#"${port%%[!0]*}"}
    [[ -n $port && ${#port} -le 5 ]] && (( port <= 65535 )) || return 1
    printf '%s %s\n' "$host" "$port"
}

summary_irc_endpoint() {
    grep -qsFx 'SUBSPACE_IRC_MODE=remote' "$1" || return 1
    irc_endpoint "$(sed -n 's/^SUBSPACE_IRC_HOST=//p' "$1")" "$(sed -n 's/^SUBSPACE_IRC_PORT=//p' "$1")"
}

irc_endpoint_in() {
    local endpoint
    endpoint=$(summary_irc_endpoint "$1") && [ "$endpoint" = "$2 $3" ]
}

uses_saved_irc() {
    local saved_host=$1 saved_port=$2 option mode='' host='' port='' endpoint
    if "$local_demo"; then return 1; fi
    # Test explicit options against the binding, not a separately published fleet summary.
    set -- ${passthrough[@]+"${passthrough[@]}"}
    while [ $# -gt 0 ]; do
        option=$1; shift
        case $option in
            --irc) mode=${1:-}; [ $# = 0 ] || shift ;;
            --irc=*) mode=${option#*=} ;;
            --irc-host) host=${1:-}; [ $# = 0 ] || shift ;;
            --irc-host=*) host=${option#*=} ;;
            --irc-port) port=${1:-}; [ $# = 0 ] || shift ;;
            --irc-port=*) port=${option#*=} ;;
        esac
    done
    [ "$mode" != local ] || return 1
    # Compare as setup reads them; a spelling setup would refuse is refused here first.
    endpoint=$(irc_endpoint "${host:-$saved_host}" "${port:-$saved_port}") || die 'Invalid --irc-host or --irc-port.'
    [ "$endpoint" = "$saved_host $saved_port" ]
}

irc_server_ready() {
    # irc_server_ready NAME: under NAME's lock, stop unless the shared IRC server NAME has a published summary. Its
    # publishing marker means its last setup did not finish (do_irc_server), never that the server moved.
    local dir=$home/targets/$1
    [ ! -e "$dir/publishing" ] ||
        die "The shared IRC server '$1' did not finish its last setup. Run ./install.sh irc-server --target $1 again."
    [ -f "$dir/summary.env" ] || die "No shared IRC server '$1'. Run ./install.sh irc-server first."
}

resolve_irc_route() {
    local installing=$1 name=$2 host=$3 port=$4 source=saved legacy=false server summary endpoint server_host server_port
    if [ -n "$irc_target" ]; then source=given; fi
    irc_route=("$name" "$host" "$port" "$source" superseded '' '' false)
    [ -n "$name" ] || return 0
    server=$home/targets/$name
    if [ "$source" = saved ]; then
        [ -d "$server" ] || return 0
        if [ -z "$host" ]; then
            if "$local_demo"; then return 0; fi
            # Main saved only the target's name. Recover its old endpoint from this fleet, not the named server.
            endpoint=$(summary_irc_endpoint "$state/summary.env") || return 0
            host=${endpoint% *} port=${endpoint#* } legacy=true
        fi
        if "$installing"; then uses_saved_irc "$host" "$port" || return 0
        elif ! irc_endpoint_in "$state/summary.env" "$host" "$port"; then return 0
        fi
    fi
    irc_server_ready "$name"
    summary=$(cat -- "$server/summary.env") || die 'Could not read the shared IRC summary.'
    endpoint=$(irc_endpoint "$(sed -n 's/^SUBSPACE_IRC_HOST=//p' <<< "$summary")" \
                            "$(sed -n 's/^SUBSPACE_IRC_PORT=//p' <<< "$summary")") ||
        die 'The shared IRC summary has no valid endpoint.'
    server_host=${endpoint% *} server_port=${endpoint#* }
    if [ "$source" = saved ] && [ "$host $port" != "$endpoint" ]; then
        if "$legacy"; then die 'The legacy IRC server has moved; run install with --irc-server to select it explicitly.'; fi
        return 0
    fi
    if [ "$source" = given ] && ! "$installing" &&
        ! irc_endpoint_in "$state/summary.env" "$server_host" "$server_port"; then return 0; fi
    irc_route=("$name" "$server_host" "$server_port" "$source" used
               "$(sed -n 's/^SUBSPACE_IRC_CERTIFICATE_SEEDS=//p' <<< "$summary")"
               "$(sed -n 's/^SUBSPACE_IRC_SELF_SIGNED=//p' <<< "$summary")" "$legacy")
}

check_irc_route() {
    # Right after publish_summary, before the shared server, the bundle or the API registration: the endpoint setup
    # published must be the route's. A given server's mismatch stops; a saved binding it no longer uses is superseded.
    if [ "${irc_route[irc_use]}" = used ] &&
        ! irc_endpoint_in "$state/summary.env" "${irc_route[irc_host]}" "${irc_route[irc_port]}"; then
        [ "${irc_route[irc_source]}" = saved ] || die 'The setup used a different IRC endpoint from the given server.'
        irc_route[irc_use]=superseded
    fi
}

commit_irc_route() {
    # commit_irc_route install|desktop: save or forget the resolved IRC binding (check_irc_route).
    if [ "${irc_route[irc_use]}" = used ]; then
        if [ "$1" = install ] || "${irc_route[irc_legacy]}"; then
            save_irc_binding "${irc_route[@]:0:3}"
        fi
    elif [ "$1" = install ] || [ "${irc_route[irc_source]}" = saved ]; then
        rm -f -- "$state/irc-target" || die 'Could not forget the saved IRC binding.'
    fi
}

save_irc_binding() {
    write_private "$state/irc-target" 0600 printf '%s\n' "$@" || die 'Could not save the IRC binding.'
}

freeze_legacy_irc_binding() {
    # A name-only file inherits the old summary's endpoint. Pin that meaning before replacing the summary, even
    # for a superseded route: a later workstation failure must not make a retry interpret it as the new endpoint.
    local name extra endpoint binding=$state/irc-target
    [ -f "$binding" ] || return 0
    {
        IFS= read -r name || return 0
        if IFS= read -r extra || [ -n "$extra" ]; then return 0; fi
    } < "$binding" || die 'Could not read the saved IRC binding.'
    [[ $name =~ ^[a-z0-9][a-z0-9-]*$ ]] || return 0
    if endpoint=$(summary_irc_endpoint "$state/summary.env"); then
        save_irc_binding "$name" "${endpoint% *}" "${endpoint#* }"
    else
        # It was already unused. Do not let the new summary give it an endpoint it never had.
        rm -f -- "$binding" || die 'Could not forget the saved IRC binding.'
    fi
}

open_upload() {
    # This run's upload on the VM, removed once setup's results are read, or however the run ends (cleanup_setup_run).
    local candidate
    trap cleanup_setup_run EXIT
    candidate=$(vm sudo -n mktemp -d /root/subspace-setup-run.XXXXXXXX && printf '.') ||
        die "Could not create this run's upload on the VM."
    candidate=${candidate%$'\n.'}
    valid_upload "$candidate" || die 'Invalid upload directory from the VM.'
    upload=$candidate
}

dry_run_setup() {
    # dry_run_setup FAILURE SETUP_ARGS...: run subspace-setup --dry-run, which changes nothing on the VM and returns no
    # results, then remove its upload.
    local failure=$1 status=0 setup_action setup_message setup_id setup_keep
    shift
    run_setup_upload dry-run '' "$@" || status=$?
    setup_outcome dry-run "$failure" "$status"
    complete_upload_outcome
}

# Decide the result and retention once. Do not clear the launch guard while reading the receipt or confirming.
setup_outcome() {
    local mode=$1 failure=$2 status=$3 receipt=${4:-} code=${5:-0} stopped=false uncertain=false LC_ALL=C
    setup_action=fail setup_message=$failure setup_id='' setup_keep=true
    if [ "$status" -ge 128 ]; then uncertain=true; fi
    if [ "$mode" = dry-run ]; then
        setup_keep=$uncertain
        if "$uncertain"; then setup_message="$failure The setup outcome is unknown."; fi
        if [ "$status" = 0 ]; then setup_action='done'; fi
        return
    fi
    if [ "$code" != 0 ]; then
        setup_message="$failure The lockdown receipt could not be read; the outcome is unknown."
        return
    fi
    case $receipt in watchdog-stopped$'\n'*) stopped=true; receipt=${receipt#watchdog-stopped$'\n'} ;; esac
    case $receipt in
        none|stopped)
            if [ "$receipt" = stopped ] || "$stopped" || ! "$uncertain"; then setup_keep=false
            else setup_message="$failure The setup outcome is unknown; setup may still be starting."; fi
            if [ "$status" = 0 ]; then setup_message='Setup finished without recording its lockdown.'; fi
            return ;;
        running|applying)
            if "$stopped"; then
                setup_keep=false
                setup_message="$failure The setup watchdog stopped the run."
            else
                setup_message="$failure Setup recorded no outcome ($receipt); the outcome is unknown."
            fi
            return ;;
        off) setup_id=off ;;
        *)
            if [[ ! $receipt =~ ^([0-9a-f]{16})( ([1-9][0-9]{0,11}))?$ ]]; then
                setup_message='Invalid lockdown confirmation receipt from the VM.'
                return
            fi
            setup_id=${BASH_REMATCH[1]} ;;
    esac
    code=0
    confirm_lockdown "$setup_id" || code=$?
    if "$stopped" || ! "$uncertain"; then setup_keep=false; fi
    case $code in
        0) ;;
        42) setup_message='The lockdown change rolled back or was replaced on the VM.'; return ;;
        *) setup_keep=true; setup_message='The lockdown confirmation outcome is unknown.'; return ;;
    esac
    if "$stopped"; then setup_message="$failure The setup watchdog stopped the run."
    elif "$uncertain"; then setup_message="$failure The setup outcome is unknown; it may still be finishing."
    elif [ "$status" = 0 ]; then setup_action=results; fi
}

complete_upload_outcome() {
    keep_upload=$setup_keep
    case $setup_action in
        fail) die "$setup_message" ;;
        done) remove_upload ;;
        results) receive_setup_results ;;
    esac
}

finish_setup_run() {
    local finish=$1 failure=$2 before=$3 status=0 code=0 receipt file setup_action setup_message setup_id setup_keep demo_started=false
    shift 3
    run_setup_upload install "$before" "$@" || status=$?
    receipt=$(read_setup_receipt 2>/dev/null) || code=$?
    case $receipt in demo-network-started$'\n'*) demo_started=true; receipt=${receipt#demo-network-started$'\n'} ;; esac
    setup_outcome install "$failure" "$status" "$receipt" "$code"
    if [ -n "$demo_port_reservation" ] && [ "$code" = 0 ] && [ "$status" -lt 128 ] &&
        [ "$receipt" = none ] && ! "$demo_started"; then
        demo_port_may_be_used=false
    fi
    complete_upload_outcome
    file=$(setup_result summary.env) || exit 1
    read_summary "$file"
    if [ "$setup_id" = off ]; then
        [ "$SUBSPACE_LOCKDOWN" = 0 ] || die 'Setup summary disagrees with the lockdown receipt.'
    else
        [ "$SUBSPACE_LOCKDOWN" = 1 ] && [ "$SUBSPACE_LOCKDOWN_ID" = "$setup_id" ] ||
            die 'Setup summary disagrees with the lockdown receipt.'
    fi
    require_private
    if [ -f "$setup_results/artifact-errors.txt" ]; then
        sed 's/^/    /' "$setup_results/artifact-errors.txt" >&2
        die "Setup finished and the lockdown is confirmed, but it could not gather the files above. Run the installer again."
    fi
    "$finish"
}

setup_result() {
    # setup_result NAME: the path of this run's result NAME, which setup must have returned.
    [ -f "$setup_results/$1" ] || die "The setup result is missing $1."
    printf '%s\n' "$setup_results/$1"
}

do_ssh() {
    # ./install.sh ssh [ssh options] [-- command...]: ssh options go before the host, the command after it.
    local -a options=() remote_command=()
    while [ $# -gt 0 ]; do
        if [ "$1" = -- ]; then shift; remote_command=("$@"); break; fi
        options+=("$1"); shift
    done
    exec ssh ${options[@]+"${options[@]}"} "${ssh_args[@]}" ${remote_command[@]+"${remote_command[@]}"}
}

vm() {
    # vm [ssh options --] command...: run a command on the target.
    ssh_opts
    ssh -o BatchMode=yes "${ssh_args[@]}" "$@"
}

vm_tty() {
    ssh_opts
    if [ -t 0 ] && [ -t 1 ]; then
        ssh -t "${ssh_args[@]}" "$@"
    else
        ssh -o BatchMode=yes "${ssh_args[@]}" "$@"
    fi
}

fresh_ssh_opts() {
    ssh_opts
    ssh_args=(-o BatchMode=yes -o ControlMaster=no -o ControlPath=none -o ConnectTimeout=10
              -o ServerAliveInterval=5 -o ServerAliveCountMax=2 "${ssh_args[@]}")
}

vm_fresh() {
    fresh_ssh_opts
    # shellcheck disable=SC2029 # The arguments are the remote command line, as vm's are.
    ssh "${ssh_args[@]}" "$@"
}

vm_fresh_bounded() (
    # macOS has no coreutils timeout. Capture into a file so a lingering proxy cannot hold the caller's pipe open.
    local scratch child timer code=0 result=false
    if [ "$1" = --result ]; then result=true; shift; fi
    scratch=$(mktemp -d) || return 124
    fresh_ssh_opts
    (
        # Bound writes in the SSH child even if the VM ignores its own limits. Bash measures this in KiB.
        if "$result"; then ulimit -f 32768 || exit 1; fi
        # shellcheck disable=SC2029 # The arguments are the remote command line, as vm's are.
        exec ssh "${ssh_args[@]}" "$@" 6>&- 7>&- 8>&-
    ) > "$scratch/output" &
    child=$!
    (
        local nap=''
        trap '[ -z "$nap" ] || kill "$nap" 2>/dev/null; exit 0' TERM
        sleep 35 & nap=$!  # Two 35 s calls fit the VM's 80 s budget (remote: receipt 5 s, confirm-id 15 s).
        wait "$nap" || exit 0
        : > "$scratch/expired"
        kill -KILL "$child" 2>/dev/null || true
    ) </dev/null >/dev/null 2>&1 6>&- 7>&- 8>&- &
    timer=$!
    wait "$child" 2>/dev/null || code=$?
    kill "$timer" 2>/dev/null || true
    wait "$timer" 2>/dev/null || true
    if [ -f "$scratch/expired" ]; then code=124
    elif ! "$result" || [ "$code" = 0 ]; then cat "$scratch/output" || code=$?; fi
    rm -rf -- "$scratch"
    return "$code"
)

read_setup_receipt() {
    # 5 s remotely, within the 35 s connection cap; the 80 s VM budget also covers confirm-id (15 s remotely). The
    # watchdog writes its marker only once the receipt's writer has exited, so the receipt is read after the marker:
    # an ID written just before the kill is confirmed, never discarded.
    vm_fresh_bounded sudo -n timeout -k 2 5 sh -c \
        "'if test -e $upload/demo-network-started; then echo demo-network-started; fi &&
          if test -f $upload/setup-stopped; then echo watchdog-stopped; fi && cat $upload/lockdown-confirmation'"
}

quote_args() {
    local out='' arg
    for arg in "$@"; do out="$out $(printf '%q' "$arg")"; done
    printf '%s' "$out"
}

# Local VM (Lima) ------------------------------------------------------------

lima_install() {
    type -P limactl >/dev/null && return 0  # The executable: limactl is also this script's wrapper function.
    say "Lima is not installed. It runs the fleet VM with Apple's Virtualization framework (macOS) or QEMU/KVM (Linux)."
    note "Project: https://lima-vm.io (Apache-2.0, a CNCF project)."
    if command -v brew >/dev/null 2>&1; then
        if [ "$install_deps" = true ] || confirm "Install Lima with Homebrew (brew install lima)?"; then
            brew install lima
            return 0
        fi
        die "Lima is required for a local VM. Install it (brew install lima) or rerun with --install-deps."
    fi
    if [ "$os" = Linux ]; then
        if [ "$install_deps" = true ] || confirm "Download the latest Lima release from GitHub into ~/.local (checksum verified)?"; then
            lima_from_github
            return 0
        fi
    fi
    die "Install Lima (https://lima-vm.io/docs/installation/), or rerun with --install-deps."
}

lima_from_github() {
    local tag version file work machine
    command -v curl >/dev/null 2>&1 || die "curl is required to download Lima."
    tag=$(curl -fsSL https://api.github.com/repos/lima-vm/lima/releases/latest | sed -n 's/.*"tag_name": *"\(v[0-9.]*\)".*/\1/p' | head -n1)
    [ -n "$tag" ] || die "Could not find the latest Lima release."
    version=${tag#v}
    case $arch in x86_64|amd64) machine=x86_64 ;; aarch64|arm64) machine=aarch64 ;; *) die "Unsupported CPU $arch." ;; esac
    file=lima-$version-Linux-$machine.tar.gz
    work=$(mktemp -d)
    curl -fsSL -o "$work/$file" "https://github.com/lima-vm/lima/releases/download/$tag/$file"
    curl -fsSL -o "$work/SHA256SUMS" "https://github.com/lima-vm/lima/releases/download/$tag/SHA256SUMS"
    (cd "$work" && grep " $file\$" SHA256SUMS | sha256sum --check --status) || die "Lima download failed its checksum."
    mkdir -p "$HOME/.local"
    tar -C "$HOME/.local" -xzf "$work/$file"
    rm -rf "$work"
    export PATH="$HOME/.local/bin:$PATH"
    note "Installed Lima $version in ~/.local. Add ~/.local/bin to your PATH."
}

qemu_check() {
    [ "$os" = Linux ] || return 0
    local qemu
    case $arch in x86_64|amd64) qemu='qemu-system-x86_64' ;; *) qemu='qemu-system-aarch64' ;; esac
    if ! command -v "$qemu" >/dev/null 2>&1; then
        say "QEMU is not installed. Lima uses it with KVM to run the VM."
        local pkgs=
        if command -v apt-get >/dev/null 2>&1; then
            case $arch in x86_64|amd64) pkgs="qemu-system-x86 qemu-utils ovmf" ;; *) pkgs="qemu-system-arm qemu-utils qemu-efi-aarch64" ;; esac
            if [ "$install_deps" = true ] || confirm "Install $pkgs with apt (needs sudo)?"; then
                # shellcheck disable=SC2086
                sudo apt-get update -qq && sudo apt-get install -y $pkgs
            fi
        elif command -v dnf >/dev/null 2>&1; then
            if [ "$install_deps" = true ] || confirm "Install qemu-kvm, qemu-img and edk2-ovmf with dnf (needs sudo)?"; then
                sudo dnf install -y qemu-kvm qemu-img edk2-ovmf
            fi
        elif command -v pacman >/dev/null 2>&1; then
            if [ "$install_deps" = true ] || confirm "Install qemu-base and edk2-ovmf with pacman (needs sudo)?"; then
                sudo pacman -S --needed --noconfirm qemu-base edk2-ovmf
            fi
        fi
        command -v "$qemu" >/dev/null 2>&1 || die "Install QEMU ($qemu) and run this again."
    fi
    if [ ! -r /dev/kvm ] || [ ! -w /dev/kvm ]; then
        die "You cannot use /dev/kvm. Enable virtualisation in firmware, then: sudo usermod -aG kvm \"\$USER\" and log in again."
    fi
}

lima_create() {
    local vm=$target status
    lima_install
    qemu_check
    if [ "$os" = Darwin ]; then
        major=$(sw_vers -productVersion | cut -d. -f1)
        [ "$major" -ge 13 ] || die "Apple's Virtualization framework needs macOS 13 or later."
    fi
    status=$(limactl list --format '{{.Status}}' "$vm" 2>/dev/null || true)
    if [ -z "$status" ]; then
        say "Creating local VM '$vm' (Ubuntu 24.04, $cpus CPUs, ${memory} GiB memory, ${disk} GiB disk, $vm_type)."
        note "Plain mode: no host folders are shared and no ports are forwarded automatically."
        limactl create --tty=false --name="$vm" --vm-type="$vm_type" --plain --mount-none \
            --cpus="$cpus" --memory="$memory" --disk="$disk" \
            --set='.ssh.loadDotSSHPubKeys = false | .ssh.forwardAgent = false | .ssh.forwardX11 = false' \
            template:ubuntu-24.04
        status=Stopped
    fi
    if [ "$status" != Running ]; then
        say "Starting '$vm'."
        limactl start --tty=false "$vm"
    fi
    mkdir -p "$state"
    printf 'KIND=lima\nVM=%s\n' "$vm" > "$state/target.env"
}

# Remote VM (SSH) ------------------------------------------------------------

pin_keys() {
    # pin_keys IN OUT: keep only IN's known_hosts lines whose key has the fingerprint $host_key.
    local line fingerprint one
    one=$(mktemp)
    : > "$2"
    while IFS= read -r line; do
        case $line in ''|'#'*) continue ;; esac
        printf '%s\n' "$line" > "$one"
        fingerprint=$(ssh-keygen -lf "$one" 2>/dev/null | awk '{ print $2 }')
        if [ "$fingerprint" = "$host_key" ]; then printf '%s\n' "$line" >> "$2"; fi
    done < "$1"
    rm -f "$one"
    [ -s "$2" ]
}

scan_keys() {
    # scan_keys HOST OUT: record HOST's SSH host key(s) without trusting them yet.
    if [ -n "$ssh_proxy" ]; then
        # ssh-keyscan cannot use a ProxyCommand: record the one key a first connection offers.
        : > "$2"
        ssh -F "$state/ssh_config" -o BatchMode=yes -o StrictHostKeyChecking=no -o ControlMaster=no \
            -o ControlPath=none -o UserKnownHostsFile="$2" subspace-target true >/dev/null 2>&1 || true
    elif [ -n "$host_key" ]; then
        ssh-keyscan -p "$ssh_port" -t ed25519,ecdsa,rsa "$1" 2>/dev/null > "$2" || true
    else
        # Just one key, so the fingerprint the user compares is the only key trusted.
        local type
        for type in ed25519 ecdsa rsa; do
            ssh-keyscan -p "$ssh_port" -t "$type" "$1" 2>/dev/null > "$2" || true
            [ -s "$2" ] && break
        done
    fi
    [ -s "$2" ] || die "Could not reach SSH on $1:$ssh_port."
}

remote_connect() {
    local user host
    case $remote in *@*) user=${remote%@*}; host=${remote#*@} ;; *) die "--remote needs USER@HOST." ;; esac
    case "$user$host" in *[!A-Za-z0-9._@:%-]*) die "Unexpected characters in $remote." ;; esac
    [ -z "$identity" ] || [ -f "$identity" ] || die "No SSH key at $identity."
    mkdir -p "$state" "$home/cm"
    chmod 700 "$home" "$home/targets" "$state" "$home/cm"
    # A socket path has 103 usable bytes, and ssh adds a 17-byte suffix to %C's 40 while it sets one up: with a
    # SUBSPACE_HOME too long for that, the saved configuration shares no connections.
    local multiplex=true
    if (( $(printf %s "$home/cm" | LC_ALL=C wc -c) > 45 )); then multiplex=false; fi
    {
        printf 'Host subspace-target\n'
        printf '  HostName %s\n  User %s\n  Port %s\n' "$host" "$user" "$ssh_port"
        if [ -n "$identity" ]; then printf '  IdentityFile "%s"\n  IdentitiesOnly yes\n' "$identity"; fi
        if [ -n "$ssh_proxy" ]; then printf '  ProxyCommand %s\n' "$ssh_proxy"; fi
        printf '  UserKnownHostsFile "%s"\n  GlobalKnownHostsFile none\n' "$state/known_hosts"
        printf '  StrictHostKeyChecking yes\n  ForwardAgent no\n  ForwardX11 no\n'
        printf '  ServerAliveInterval 30\n  ServerAliveCountMax 3\n'
        if "$multiplex"; then
            printf '  ControlMaster auto\n  ControlPath "%s/cm/%%C"\n  ControlPersist 60\n' "$home"
        else
            printf '  ControlMaster no\n  ControlPath none\n'
        fi
    } > "$state/ssh_config.new" || die 'Could not stage the SSH configuration.'
    mv -f -- "$state/ssh_config.new" "$state/ssh_config" || die 'Could not save the SSH configuration.'
    if [ -s "$state/known_hosts" ] && [ -n "$host_key" ]; then
        # An explicit fingerprint always wins: keep only that key, or check the host again
        # (for example after the VM was rebuilt).
        if pin_keys "$state/known_hosts" "$state/known_hosts.new"; then
            mv -f "$state/known_hosts.new" "$state/known_hosts"
        else
            note "The saved host key for $host is not $host_key, so checking the host again."
            rm -f "$state/known_hosts" "$state/known_hosts.new"
        fi
    fi
    if [ ! -s "$state/known_hosts" ] && [ "$ssh_port" = 22 ] &&
        ssh-keygen -F "$host" 2>/dev/null | grep -v '^#' > "$state/known_hosts.new" && [ -s "$state/known_hosts.new" ]; then
        if [ -z "$host_key" ]; then
            mv -f "$state/known_hosts.new" "$state/known_hosts"
            note "Using the host key already in ~/.ssh/known_hosts for $host."
        elif pin_keys "$state/known_hosts.new" "$state/known_hosts"; then
            note "Using the host key for $host from ~/.ssh/known_hosts, which matches $host_key."
        fi
    fi
    rm -f "$state/known_hosts.new"
    if [ ! -s "$state/known_hosts" ]; then
        say "Checking $host's SSH host key."
        scan_keys "$host" "$state/known_hosts.new"
        if [ -n "$host_key" ]; then
            if ! pin_keys "$state/known_hosts.new" "$state/known_hosts"; then
                rm -f "$state/known_hosts" "$state/known_hosts.new"
                die "No host key on $host matches $host_key. Do not continue until you know why."
            fi
        else
            ssh-keygen -lf "$state/known_hosts.new" | sed 's/^/    /'
            note "Compare this with the VM's own fingerprint (cloud console boot log, or"
            note "'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub' run through your cloud's run-command)."
            if ! confirm "Does it match?"; then
                rm -f "$state/known_hosts.new"
                die "Rerun with --host-key SHA256:... once you have the VM's real fingerprint."
            fi
            mv -f "$state/known_hosts.new" "$state/known_hosts"
        fi
        rm -f "$state/known_hosts.new"
    fi
    # Never reuse a connection opened before the key was (re)pinned.
    ssh -F "$state/ssh_config" -O exit subspace-target >/dev/null 2>&1 || true
    printf 'KIND=ssh\nHOST=%s\n' "$remote" > "$state/target.env"
    load_target
    vm true || die "SSH to $remote failed. Check the user, key and that the VM allows your address."
    vm sudo -n true || die "$user needs passwordless sudo on the VM for setup."
}

# Payload --------------------------------------------------------------------

run_setup_upload() {
    # Pack the payload, its source record and its receiver here and spool
    # them to this run's upload without a VM lock, each failing with its own message, then run that receiver in one
    # foreground TTY command, which publishes and runs setup (receive-payload.sh).
    local mode=$1 before=$2 file code=0
    shift 2
    say "Copying the installer to the VM."
    payload_scratch=$(mktemp -d) || die 'Could not create payload scratch space.'
    # Build the whole payload before spooling any of its files; run-only inputs may already be in the upload.
    (cd "$root" && sh "$root/subspace-installer/pack-payload.sh" "$payload_scratch" "$root") ||
        die 'Could not pack the installer; read the message above.'
    for file in payload.tgz source.json receiver.sh; do
        vm sudo -n sh -c "'umask 077; cat > $upload/$file'" < "$payload_scratch/$file" ||
            die 'Could not spool the installer on the VM.'
    done
    rm -rf -- "$payload_scratch"
    payload_scratch=
    [ -z "$before" ] || "$before"
    keep_upload=true
    if [ -n "$demo_port_reservation" ]; then demo_port_may_be_used=true; fi
    vm_tty sudo -n bash "$upload/receiver.sh" "$upload" "$mode" -- "$(quote_args "$@")" || code=$?
    return "$code"
}

on_target() {
    # on_target NAME command...: run one of this script's functions against another saved target.
    # shellcheck disable=SC2030
    ( state=$home/targets/$1; shift; load_target; "$@" )
}

write_private() {
    # write_private FILE MODE WRITER...: publish the writer's output whole, only once it succeeds.
    local file=$1 mode=$2 temp
    shift 2
    [ ! -d "$file" ] || { note "Could not save $file: it is a directory."; return 1; }
    temp=$(mktemp "${file%/*}/.${file##*/}.XXXXXXXX") || return
    if ! "$@" > "$temp" || ! chmod "$mode" "$temp" || ! mv -f -- "$temp" "$file"; then
        rm -f -- "$temp"
        return 1
    fi
}

receive_setup_results() {
    # This run's results, kept private to it; then the VM's copy of its upload goes.
    local archive members name size file
    setup_results=$(mktemp -d) || die 'Could not create a private results directory.'
    archive=$setup_results/result.tgz
    # Do not let an unresponsive result source hold the target locks again during error cleanup.
    keep_upload=true
    write_private "$archive" 0600 vm_fresh_bounded --result sudo -n cat "$upload/result.tgz" ||
        die 'Could not read setup results within the 32 MiB and 35 second limits.'
    keep_upload=false
    # GNU tar and bsdtar show the byte count in different columns (use numeric owners). Reject the whole
    # archive before reading any member unless every entry is a unique, expected regular file of at most 4 MiB.
    members=$(LC_ALL=C tar -tvzf "$archive" --numeric-owner | LC_ALL=C awk '
        length($1) != 10 || $1 !~ /^-[rwxstST-]+$/ { exit 1 }
        NF == 6 && $2 ~ /^[0-9]+\/[0-9]+$/ { n = $3 }
        NF == 9 && $2 ~ /^[0-9]+$/ && $3 ~ /^[0-9]+$/ && $4 ~ /^[0-9]+$/ { n = $5 }
        {
            if ($NF !~ /^(summary\.env|audit\.txt|audit\.exit|artifact-errors\.txt|ca\.pem|irc\.password|irc-bundle\.json|stargate-api\.token|fleet-registration\.json|local-demo\.json)$/ ||
                seen[$NF]++ || n !~ /^[0-9]+$/ || n > 4194304) exit 1
            printf "%s %d\n", $NF, n
            n = ""
        }
        END { if (!seen["summary.env"]) exit 1 }
    ') || die 'Invalid setup results archive.'
    # Stream bytes to files we create ourselves; never let tar create paths, links or metadata.
    while read -r name size; do
        file=$setup_results/$name
        tar -xOzf "$archive" -- "$name" | head -c "$((size + 1))" > "$file" || die 'Could not read setup result data.'
        [[ $(wc -c < "$file") -eq $size ]] || die 'Invalid setup result size.'
    done <<< "$members"
    remove_upload
}

publish_summary() {
    # The target's saved summary, which later commands (tunnel, desktop) and other fleets read, replaced whole.
    local file
    file=$(setup_result summary.env) || exit 1
    write_private "$state/summary.env" 0600 cat -- "$file" || die "Could not save $state/summary.env."
}

confirm_lockdown() {
    local id=$1
    [ "$id" != off ] || return 0
    say 'Confirming the lockdown over a new SSH connection.'
    # 15 s remotely, within the 35 s connection cap; the 80 s VM budget also covers the receipt (5 s remotely).
    vm_fresh_bounded sudo -n timeout -k 2 15 subspace-setup lockdown confirm-id "$id"
}

require_private() {
    # The receipt has already confirmed the lockdown, independently of this archive.
    local audit audit_exit
    audit=$(setup_result audit.txt) || exit 1
    audit_exit=$(setup_result audit.exit) || exit 1
    if [ "${SUBSPACE_LOCKDOWN:-1}" = 0 ]; then
        say "WARNING: setup ran with --no-lockdown, so this VM has no lockdown firewall or SSH hardening."
        grep '^FAIL' "$audit" >&2 || true
        return 0
    fi
    if [ "$(cat "$audit_exit")" != 0 ]; then
        grep '^FAIL' "$audit" >&2 || true
        die "Setup finished, but the privacy audit failed. Fix the FAIL lines, then run the installer again."
    fi
    say "The lockdown is confirmed and the privacy audit passed."
}

read_summary() {
    local file=${1:-$state/summary.env}
    [ -f "$file" ] || die "No fleet summary yet; run the install first."
    SUBSPACE_PORTS='' SUBSPACE_IRC_MODE='' SUBSPACE_STARGATE_API='' SUBSPACE_FLEET_NAME='' SUBSPACE_FLEET_SLUG=''
    SUBSPACE_ADMIN_ACCOUNT='' SUBSPACE_CHANNELS='' SUBSPACE_IRC_HOST='' SUBSPACE_IRC_PORT=''
    SUBSPACE_AGENTSVIEW='' SUBSPACE_AGENTSVIEW_PORT='' SUBSPACE_PREVIEW_URL=''
    SUBSPACE_LOCKDOWN='' SUBSPACE_LOCKDOWN_ID='' SUBSPACE_FLEET_UNIVERSE='' SUBSPACE_SIGN_IN=''
    SUBSPACE_IRC_ADVERTISE_HOST='' SUBSPACE_IRC_ADVERTISE_PORT=''
    local key value
    while IFS='=' read -r key value; do
        case $key in
            *[!A-Z_]*|'') continue ;;
            SUBSPACE_*) eval "$key=\$value" ;;
        esac
    done < "$file"
}

# Desktop ----------------------------------------------------------------------

desktop_dir() {
    if [ -n "${SUBSPACE_DESKTOP_DIR:-}" ]; then
        printf '%s' "$SUBSPACE_DESKTOP_DIR"
    elif [ "$os" = Darwin ] && [ ! -f "$HOME/.config/subspace/config.json" ]; then
        printf '%s' "$HOME/Library/Application Support/subspace"
    else
        printf '%s' "${XDG_CONFIG_HOME:-$HOME/.config}/subspace"
    fi
}

json_string() {
    printf '"%s"' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')"
}

network_entry() {
    # network_entry ROUTE: the desktop's IRC network for this fleet, through the shared IRC server ROUTE, if any.
    local route=$1 id name host port tls password ca channels='' channel
    for channel in $SUBSPACE_CHANNELS; do channels="$channels${channels:+, }$(json_string "$channel")"; done
    if [ -n "$route" ] && [ -f "$home/targets/$route/hq-$SUBSPACE_ADMIN_ACCOUNT" ]; then
        channels="$channels${channels:+, }$(json_string '#org-hq')"
    fi
    if [ "$SUBSPACE_IRC_MODE" = remote ]; then
        id=$route name="Shared IRC ($SUBSPACE_IRC_HOST)" host=$SUBSPACE_IRC_HOST port=$SUBSPACE_IRC_PORT tls=true
        password=$home/targets/$route/$SUBSPACE_ADMIN_ACCOUNT.password
        ca=$home/targets/$route/ca.pem
    else
        id=$SUBSPACE_FLEET_SLUG name="$SUBSPACE_FLEET_NAME (fleet VM)" host=127.0.0.1 port=6667 tls=false
        if [ -n "$SUBSPACE_IRC_ADVERTISE_HOST" ]; then
            # A paired fleet's record names its private name, with TLS: Channels needs the same.
            case $SUBSPACE_IRC_ADVERTISE_PORT in
                ''|*[!0-9]*) die "Invalid SUBSPACE_IRC_ADVERTISE_PORT in the fleet summary." ;;
            esac
            host=$SUBSPACE_IRC_ADVERTISE_HOST port=$SUBSPACE_IRC_ADVERTISE_PORT tls=true
        fi
        password=$state/irc.password
        ca=
    fi
    printf '{\n'
    printf '  "id": %s,\n  "name": %s,\n' "$(json_string "$id")" "$(json_string "$name")"
    printf '  "host": %s,\n  "port": %s,\n  "tls": %s,\n' "$(json_string "$host")" "$port" "$tls"
    if [ -n "$ca" ] && [ -f "$ca" ]; then printf '  "caCert": %s,\n' "$(json_string "$ca")"; fi
    printf '  "nickname": %s,\n' "$(json_string "$SUBSPACE_ADMIN_ACCOUNT")"
    printf '  "sasl": { "username": %s, "passwordFile": %s },\n' \
        "$(json_string "$SUBSPACE_ADMIN_ACCOUNT")" "$(json_string "$password")"
    printf '  "channels": [%s],\n  "autoConnect": true\n}\n' "$channels"
}

write_desktop_config() {
    local route=''
    read_summary
    if [ "${irc_route[irc_use]}" = used ] && [ "$SUBSPACE_IRC_MODE" = remote ]; then route=${irc_route[irc_name]}; fi
    write_fleet_universe
    write_agentsview_visibility
    if [ "$SUBSPACE_IRC_MODE" = remote ] && [ -z "$route" ]; then
        say "This fleet uses an IRC server this installer does not manage ($SUBSPACE_IRC_HOST:$SUBSPACE_IRC_PORT)."
        note "In the desktop, add it under Settings > Channels > Add network: that host and port with TLS,"
        note "your IRC account '$SUBSPACE_ADMIN_ACCOUNT' and the password that server's operator gave you."
        write_fleet_console
        return
    fi
    local dir file entry
    dir=$(desktop_dir)/irc
    file=$dir/config.json
    entry=$(network_entry "$route")
    mkdir -p "$dir"
    chmod 700 "$dir"
    if [ ! -s "$file" ]; then
        printf '{\n  "networks": [\n%s\n  ]\n}\n' "$(printf '%s\n' "$entry" | sed 's/^/    /')" > "$file"
        chmod 600 "$file"
        say "Wrote the desktop's IRC connection to $file."
        write_fleet_console
        return
    fi
    if have_python; then
        python3 -B - "$file" "$entry" <<'PY'
import json, os, sys
path, entry = sys.argv[1], json.loads(sys.argv[2])
config = json.load(open(path))
networks = [n for n in config.get("networks", []) if n.get("id") != entry["id"]]
config["networks"] = networks + [entry]
tmp = path + ".new"
with open(tmp, "w") as handle:
    os.fchmod(handle.fileno(), 0o600)
    json.dump(config, handle, indent=2)
    handle.write("\n")
os.replace(tmp, path)
PY
        say "Added the fleet's IRC connection to $file."
    else
        say "Add this network to the \"networks\" array in $file (or use Settings > Channels > Add network):"
        printf '%s\n' "$entry"
    fi
    write_fleet_console
}

have_python() {
    command -v python3 >/dev/null 2>&1 && python3 -c 'import json' >/dev/null 2>&1
}

write_fleet_universe() {
    local dir temporary universe=space
    case $SUBSPACE_FLEET_UNIVERSE in movies|business) universe=$SUBSPACE_FLEET_UNIVERSE ;; esac
    dir=$(desktop_dir)
    mkdir -p "$dir"
    temporary=$(mktemp "$dir/.fleet-universe.XXXXXX")
    printf '%s\n' "$universe" > "$temporary"
    mv -f "$temporary" "$dir/fleet-universe"
}

write_agentsview_visibility() {
    # Legacy summaries omit this choice. The selected fleet's summary controls the Space on next launch.
    case $SUBSPACE_AGENTSVIEW in 0|1) ;; *) return 0 ;; esac
    if ! have_python; then
        [ "$SUBSPACE_AGENTSVIEW" = 1 ] && return 0
        die "Python 3 is required to hide AgentsView in the desktop settings."
    fi
    local file
    file=$(desktop_dir)/config.json
    python3 -B - "$file" "$SUBSPACE_AGENTSVIEW" <<'PYCODE' ||
import json
import subprocess
import sys
import tempfile
from pathlib import Path

file = Path(sys.argv[1])
enabled = sys.argv[2] == "1"
marker = "agentsViewDisabledByInstaller"
tmp = None

def read_config():
    return file.read_text(encoding="utf-8") if file.exists() else None

try:
    before = read_config()
    config = json.loads(before) if before is not None else {}
    boards = config.setdefault("boards", {})
    if enabled:
        if config.pop(marker, None) is not True:
            sys.exit(0)
        if boards.get("agentsview") is False:
            boards["agentsview"] = True
    else:
        if boards.get("agentsview") is False:
            sys.exit(0)
        boards["agentsview"] = False
        config[marker] = True
    file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", dir=file.parent, delete=False, encoding="utf-8") as handle:
        tmp = Path(handle.name)
        if sys.platform == "darwin":
            subprocess.run(["/bin/chmod", "-N", tmp], check=True)
        json.dump(config, handle, indent=2)
        handle.write("\n")
    if read_config() != before:
        sys.exit("The desktop config changed while saving. Close Subspace and run the desktop command again.")
    tmp.replace(file)
except (AttributeError, OSError, ValueError, subprocess.CalledProcessError):
    sys.exit("Could not update the desktop config. Check that it contains a JSON object and a boards object.")
finally:
    if tmp is not None:
        tmp.unlink(missing_ok=True)
PYCODE
        die "Could not save AgentsView visibility for the next desktop launch."
}

write_agentsview() {
    have_python || die "Python 3 is required to write the AgentsView connection."
    local dir
    dir=$(desktop_dir)/agentsview
    python3 -B - "$dir" "$agentsview_url" "$agentsview_key_file" "$agentsview_clear_key" <<'PYCODE' ||
import ipaddress
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

directory, address, key_file, clear_key = sys.argv[1:]
address = address.strip()
try:
    url = urlsplit(address)
    _ = url.port  # Reject malformed or out-of-range ports.
    host = url.hostname
    loopback = host == "localhost"
    if host and not loopback:
        try:
            loopback = ipaddress.ip_address(host).is_loopback
        except ValueError:
            pass
    if (not host or url.username is not None or url.password is not None
            or any(char in address for char in "?#%\\")
            or any(char.isspace() or ord(char) < 32 for char in address)
            or not re.fullmatch(r"[a-zA-Z0-9._~/-]*", url.path)
            or (url.scheme != "https" and not (url.scheme == "http" and loopback))):
        raise ValueError
except ValueError:
    sys.exit("Use an HTTPS AgentsView address or an HTTP address on this computer, with a simple path and without credentials, a query or a fragment.")

key = ""
directory = Path(directory)
path = directory / "config.json"
if key_file:
    try:
        source = os.open(key_file, os.O_RDONLY | os.O_NONBLOCK)
        with os.fdopen(source, encoding="ascii") as handle:
            info = os.fstat(handle.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                sys.exit("The AgentsView key file must be a regular file accessible only to its owner.")
            if sys.platform == "darwin":
                acl = subprocess.check_output(["/bin/ls", "-Lde", "--", key_file])
                if len(acl.splitlines()) > 1:
                    sys.exit("Remove the access control list from the private AgentsView key file.")
            text = handle.read(4099)
        key = text.strip()
        if len(text) > 4098 or not key or len(key) > 4096 or not all(33 <= ord(char) <= 126 for char in key):
            sys.exit("The AgentsView key file must contain one API key without spaces.")
    except (OSError, UnicodeError, subprocess.CalledProcessError):
        sys.exit("Could not read the AgentsView key file.")
elif clear_key == "0":
    try:
        saved = json.loads(path.read_text(encoding="utf-8"))
        if saved.get("apiKey"):
            if saved.get("address", "").rstrip("/") != address.rstrip("/"):
                sys.exit("To change this AgentsView address, pass a new key file or --agentsview-clear-key.")
            sys.exit(0)
    except FileNotFoundError:
        pass
    except (AttributeError, OSError, ValueError):
        sys.exit("Could not read the saved AgentsView connection. Pass a new key file or --agentsview-clear-key.")

directory.mkdir(mode=0o700, parents=True, exist_ok=True)
tmp = None
try:
    with tempfile.NamedTemporaryFile("w", dir=directory, delete=False, encoding="utf-8") as handle:
        tmp = Path(handle.name)
        if sys.platform == "darwin":
            subprocess.run(["/bin/chmod", "-N", tmp], check=True)
        json.dump({"address": address, "apiKey": key}, handle, indent=2)
        handle.write("\n")
    tmp.replace(path)
finally:
    if tmp is not None:
        tmp.unlink(missing_ok=True)
PYCODE
        die "Could not save the AgentsView connection."
    say "AgentsView connection configured. Reopen Subspace to load it."
}

write_fleet_console() {
    # Point the Fleet Console web Space at this fleet's Stargate API through the tunnel.
    local token=$state/stargate-api.token file endpoint built_in=0
    [ "$SUBSPACE_STARGATE_API" = 1 ] && [ -s "$token" ] || return 0
    endpoint=http://127.0.0.1:${SUBSPACE_STARGATE_API_PORT:-8484}
    file=$(desktop_dir)/config.json
    # Subspace on macOS builds Fleet Console in as fleet-console and adopts an
    # entry that has only its settings, so it can be written before the app
    # first starts. Linux shows no web Spaces; another ID is an installed copy.
    if [ "$fleet_console" = fleet-console ] && [ "$os" = Darwin ]; then built_in=1; fi
    if have_python && python3 -B - "$file" "$fleet_console" "$endpoint" "$token" "$built_in" <<'PY'
import json, os, sys
path, board, endpoint, token_file, built_in = sys.argv[1:6]
config = json.load(open(path)) if os.path.exists(path) else {}
boards = config.get("webBoards")
entry = boards.get(board) if isinstance(boards, dict) else None
if entry is None and built_in == "1" and (boards is None or isinstance(boards, dict)):
    entry = config.setdefault("webBoards", {}).setdefault(board, {})
if not isinstance(entry, dict):
    sys.exit(3)
os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
entry.setdefault("settings", {})["endpoint"] = endpoint
entry.setdefault("secrets", {})["token"] = open(token_file).read().strip()
tmp = path + ".new"
with open(tmp, "w") as handle:
    os.fchmod(handle.fileno(), 0o600)
    json.dump(config, handle, indent=2)
    handle.write("\n")
os.replace(tmp, path)
PY
    then
        say "Set the Fleet Console's Stargate API address ($endpoint) and token in $file."
    else
        say "Fleet Console: enter the address $endpoint and the token from $token"
        note "in Settings > Spaces > Fleet Console; or, once Subspace has a web Space with Board ID '$fleet_console',"
        note "quit the app and run './install.sh desktop' again."
    fi
}

# Commands -------------------------------------------------------------------

setup_publication_mode() {
    local mode=install arg
    # Not ${arg,,}: macOS ships Bash 3.2. This helper runs in a substitution; only option classification ignores case.
    shopt -s nocasematch
    for arg in ${passthrough[@]+"${passthrough[@]}"}; do
        case ${arg%%=*} in
            --d|--dr|--dry|--dry-|--dry-r|--dry-ru|--dry-run)
                [ "$arg" = --dry-run ] || die 'Spell --dry-run in full, without a value.'
                mode=dry-run ;;
        esac
    done
    printf '%s\n' "$mode"
}

do_install() {
    # The checks of this command's own arguments come first: they read nothing of the target.
    local publication dry_run=false arg
    publication=$(setup_publication_mode) || exit 1
    if [ "$publication" = dry-run ]; then dry_run=true; fi
    for arg in ${passthrough[@]+"${passthrough[@]}"}; do
        case $arg in --api-url|--api-url=*) hosted=true ;; esac
    done
    if "$local_demo" && { [ "$mode" = remote ] || [ -n "$irc_target$api_target$database_url_file" ] || "$hosted"; }; then
        die "--local-demo requires a local VM with its own API, database and IRC."
    fi
    # A Subspace API on another host (--api-url, passed to setup) excludes another fleet's API and a database here.
    if "$hosted"; then
        [ -z "$api_target" ] || die "--api-url names the fleet's API, so --api-target does not apply."
        [ -z "$database_url_file" ] || die "--api-url uses an API on another host, which keeps its own database: leave out --database-url-file."
    else
        [ -z "$api_enrolment_token_file" ] || die "--api-enrolment-token-file goes with --api-url."
    fi
    if "$hosted"; then lock_routed_targets installing; else lock_routed_targets saved-api installing; fi
    [ -z "$database_url_file" ] || [ -z "$api_target" ] ||
        die "--database-url-file runs this VM's own Subspace API, which --api-target (given, or saved by an earlier run) leaves out."
    if "$local_demo"; then
        [ -z "$api_target" ] || die "--local-demo requires this VM's own API, not the saved --api-target."
        if [ -f "$state/target.env" ]; then
            load_target
            [ "$KIND" = lima ] || die "This target is a remote VM. Choose a new --target for the local demo."
        fi
        mode=local
    fi
    if [ -z "$mode" ]; then
        if [ -f "$state/target.env" ]; then
            load_target
            [ "$KIND" = lima ] && mode=local || mode=reuse
        elif interactive; then
            printf 'Where should the fleet run?\n  1) a new local VM on this machine\n  2) an existing VM over SSH (for example in the cloud)\n'
            printf 'Choose 1 or 2: '
            read -r choice
            case $choice in
                1) mode=local ;;
                2) printf 'SSH login (USER@HOST): '; read -r remote; mode=remote ;;
                *) die "Choose 1 or 2." ;;
            esac
        else
            die "Choose --local or --remote USER@HOST."
        fi
    fi
    case $mode in
        local) lima_create; load_target ;;
        remote) remote_connect ;;
        reuse) ;;
    esac
    vm true || die "Cannot reach the VM over SSH."
    # The fleet's record in the Subspace API names the VM by the host this computer reaches it at (target.env's HOST).
    # shellcheck disable=SC2153
    if [ "$KIND" = ssh ]; then passthrough+=(--vm-host "${HOST#*@}"); fi

    # A Subspace API on another host replaces another fleet's API, so a saved --api-target from an earlier run is set
    # aside, and forgotten once a real run succeeds.
    if "$hosted" && [ -f "$state/api-target" ]; then
        note "Leaving out the saved --api-target $(cat "$state/api-target"): --api-url names this fleet's API now."
    fi
    if [ -n "$api_target" ]; then
        [ "$api_target" != "$target" ] || die "--api-target must name another fleet."
        grep -qs '^SUBSPACE_API=1$' "$home/targets/$api_target/summary.env" ||
            die "No fleet '$api_target' with a Subspace API. Install that fleet first, without --no-api."
        on_target "$api_target" vm sudo -n subspace-setup register-fleet --check ||
            die "The Subspace API on '$api_target' cannot register this fleet; nothing was changed."
        passthrough+=(--shared-api-target)
    fi
    if "$local_demo"; then
        [ "$KIND" = lima ] || die "--local-demo requires a local VM with its own API."
        passthrough+=(--local-demo)
        if ! "$dry_run"; then check_local_demo_profile; fi
    elif [ -f "$state/local-demo-port" ]; then
        die "Rerun this target with --local-demo."
    fi
    # subspace-setup --dry-run changes nothing on the VM: the files it is given go to this run's upload, which is
    # removed afterwards, never over the inputs (such as the database URL) that the next real run uses. A real run's
    # own copies (the IRC operator's passwords) go there too.
    open_upload
    if [ "${irc_route[irc_use]}" = used ] && [ "${irc_route[irc_source]}" = given ]; then
        passthrough+=(--irc remote --irc-host "${irc_route[irc_host]}" --irc-port "${irc_route[irc_port]}")
        if [ "${irc_route[irc_seeds]}" = 1 ]; then
            passthrough+=(--managed-shared-irc)
        else
            passthrough+=(--irc-auth password)
        fi
        if [ "${irc_route[irc_self_signed]}" = 1 ]; then
            upload_input irc-ca "$home/targets/${irc_route[irc_name]}/ca.pem"
        else
            passthrough+=(--irc-ca '')
        fi
    fi

    # Each file travels over SSH on standard input, never in a command line: the database URL holds its password.
    [ -z "$database_url_file" ] || upload_input database-url-file "$database_url_file"
    [ -z "${preview_cloudflare_credentials_file:-}" ] ||
        upload_input preview-cloudflare-credentials-file "$preview_cloudflare_credentials_file"
    [ -z "$agentsview_database_url_file" ] || upload_input agentsview-database-url-file "$agentsview_database_url_file"
    [ -z "$agentsview_reader_url_file" ] || upload_input agentsview-reader-url-file "$agentsview_reader_url_file"
    [ -z "$database_ca_file" ] || upload_input database-ca-file "$database_ca_file"
    # Run-only credentials stay in this upload (setup keeps only what it needs).
    [ -z "$irc_operator_password_file" ] || upload_input irc-operator-password-file "$irc_operator_password_file"
    [ -z "$irc_operator_account_password_file" ] ||
        upload_input irc-operator-account-password-file "$irc_operator_account_password_file"
    [ -z "$api_enrolment_token_file" ] || upload_input api-enrolment-token-file "$api_enrolment_token_file"

    local -a setup_args=(setup)
    interactive || setup_args+=(--non-interactive)
    if "$dry_run"; then
        setup_args+=(${passthrough[@]+"${passthrough[@]}"})
        say "Running subspace-setup --dry-run on the VM from $upload, which is removed afterwards."
        dry_run_setup "The dry run failed; read subspace-setup's output above." "${setup_args[@]}"
        say "Dry run complete. Run the same command without --dry-run to install."
        return
    fi
    if "$local_demo"; then
        prepare_local_demo
        say "Running subspace-setup on the VM, with loopback Headscale and the paired demo workspace."
    else
        say "Running subspace-setup on the VM. This takes a while the first time."
    fi
    setup_args+=(${passthrough[@]+"${passthrough[@]}"})
    finish_setup_run finish_install "subspace-setup failed on the VM; read its output above." '' "${setup_args[@]}"
}

finish_install() {
    local file
    freeze_legacy_irc_binding
    publish_summary
    check_irc_route
    if "$local_demo"; then
        file=$(setup_result local-demo.json) || exit 1
        finish_local_demo "$file"
    else
        finish_fleet_results
    fi
    # Only once everything else is in place: a retry keeps the binding it started from.
    commit_irc_route install
    if "$local_demo"; then return; fi
    write_desktop_config
    say "Done. Fleet '$SUBSPACE_FLEET_NAME' is running on a private VM."
    if [ -n "$SUBSPACE_PREVIEW_URL" ]; then
        note "Captain live previews use $SUBSPACE_PREVIEW_URL."
        case $SUBSPACE_PREVIEW_URL in
            http://127.0.0.1:*) note "Open previews on the workstation running ./install.sh tunnel --target $target --background." ;;
        esac
    fi
    note "1. Sign in to the fleet's shared CLIProxyAPI for the models you chose:"
    note "   Claude: ./install.sh providers login claude --target $target"
    note "   Codex:  ./install.sh providers login codex-device --target $target"
    note "   Check existing accounts with ./install.sh providers --target $target."
    note "2. Start the tunnel:   ./install.sh tunnel --target $target --background"
    if [ "$SUBSPACE_SIGN_IN" = pairing ]; then
        note "3. Pair the desktop:   the owner pairs Subspace Desktop over the private network"
        note "   (--private-network), as docs/private-access.md, 'An existing private network', describes."
    else
        note "3. Run the desktop:    make run    (it signs in to 127.0.0.1:3000 as the admin)"
    fi
    note "4. Check privacy:      ./install.sh audit --target $target"
}

finish_fleet_results() {
    # Keep this run's results on this computer and on the targets it shares.
    local file name=${irc_route[irc_name]}
    if [ "$SUBSPACE_IRC_MODE" = local ]; then
        file=$(setup_result irc.password) || exit 1
        write_private "$state/irc.password" 0600 cat -- "$file" || die "Could not save $state/irc.password."
    elif [ "${irc_route[irc_use]}" = used ] && [ "${irc_route[irc_source]}" = given ]; then
        local bundle
        bundle=$(setup_result irc-bundle.json) || exit 1
        say "Adding the fleet's accounts and channels to the shared IRC server '$name'."
        on_target "$name" vm sudo -n subspace-setup irc-server add - < "$bundle"
        on_target "$name" write_private "$home/targets/$name/$SUBSPACE_ADMIN_ACCOUNT.password" 0600 vm \
            sudo -n subspace-setup irc-server secret "$SUBSPACE_ADMIN_ACCOUNT"
        local hq hq_file=$home/targets/$name/hq-$SUBSPACE_ADMIN_ACCOUNT
        if hq=$(on_target "$name" vm sudo -n subspace-setup irc-server hq "$SUBSPACE_ADMIN_ACCOUNT" 2>/dev/null); then
            if [ "$hq" = '#org-hq' ]; then
                printf '%s\n' "$hq" > "$hq_file"
            else
                rm -f "$hq_file"
            fi
        fi
    fi
    if [ "$SUBSPACE_STARGATE_API" = 1 ]; then
        file=$(setup_result stargate-api.token) || exit 1
        write_private "$state/stargate-api.token" 0600 cat -- "$file" || die "Could not save $state/stargate-api.token."
    fi
    if [ -n "$api_target" ]; then
        local registration
        registration=$(setup_result fleet-registration.json) || exit 1
        say "Registering fleet '$SUBSPACE_FLEET_NAME' and its initiative with the Subspace API on '$api_target'."
        on_target "$api_target" vm sudo -n subspace-setup register-fleet - < "$registration"
        printf '%s\n' "$api_target" > "$state/api-target"
    fi
    if "$hosted"; then rm -f "$state/api-target"; fi
}

do_irc_server() {
    local publication
    publication=$(setup_publication_mode) || exit 1
    [ "$publication" = install ] || die 'The shared IRC server does not support --dry-run.'
    take_target_locks "$target"
    case $mode in
        local) lima_create; load_target ;;
        remote) remote_connect ;;
        '') load_target ;;
    esac
    open_upload
    local -a args=(irc-server setup)
    interactive || args+=(--non-interactive)
    args+=(${passthrough[@]+"${passthrough[@]}"})
    finish_setup_run finish_irc_server "subspace-setup irc-server failed on the VM; read its output above." mark_irc_publishing "${args[@]}"
}

mark_irc_publishing() {
    [ ! -d "$state/summary.env" ] || die "Could not remove $state/summary.env: it is a directory."
    : > "$state/publishing" || die "Could not mark '$target' as being set up."
    rm -f -- "$state/summary.env" || die "Could not remove $state/summary.env."
}

finish_irc_server() {
    # The new CA first, then the summary, then the marker goes: the server is ready again.
    local file
    file=$(setup_result ca.pem) || exit 1
    write_private "$state/ca.pem" 0644 cat -- "$file" || die 'Could not save the IRC CA.'
    publish_summary
    rm -f -- "$state/publishing" || die "Could not remove $state/publishing."
    say "Shared IRC server '$target' is ready. Add fleets with: ./install.sh --irc-server $target ..."
}

do_tunnel() {
    load_target
    [ ! -f "$state/local-demo-port" ] || die "This demo's services are available through its Headscale connection."
    read_summary
    local -a forwards=()
    local port busy=
    for port in $SUBSPACE_PORTS; do
        if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then busy="$busy $port"; fi
        forwards+=(-L "127.0.0.1:$port:127.0.0.1:$port")
    done
    [ -z "$busy" ] || die "Ports already in use here:$busy. Stop whatever uses them (for example 'make stack-down') first."
    ssh_opts
    say "Forwarding 127.0.0.1 ports$SUBSPACE_PORTS to the fleet VM."
    note "API and web app http://127.0.0.1:3000  IRC 127.0.0.1:6667  dashboard http://127.0.0.1:8070"
    if [ "$SUBSPACE_AGENTSVIEW" != 0 ]; then
        note "AgentsView http://127.0.0.1:${SUBSPACE_AGENTSVIEW_PORT:-8080}"
    fi
    [ "$SUBSPACE_STARGATE_API" = 1 ] && note "Stargate Fleet API http://127.0.0.1:8484 (token in $state/stargate-api.token)"
    if [ -n "$SUBSPACE_PREVIEW_URL" ]; then
        note "Captain live previews $SUBSPACE_PREVIEW_URL"
    fi
    local -a extra=()
    [ "$background" = true ] && extra+=(-f)
    exec ssh -N ${extra[@]+"${extra[@]}"} -o ExitOnForwardFailure=yes -o ControlMaster=no -o ControlPath=none \
        -o ServerAliveInterval=30 "${forwards[@]}" "${ssh_args[@]}"
}

read_local_demo_profile() {
    demo_state='' demo_profile=''
    [ -f "$state/local-demo-profile" ] || return 0
    local record
    record=$(cat -- "$state/local-demo-profile") || die 'Could not read the local demo profile record.'
    case $record in
        publishing$'\n'*|ready$'\n'*) demo_state=${record%%$'\n'*}; demo_profile=${record#*$'\n'} ;;
        *$'\n'*|'') die 'Invalid local demo profile record.' ;;
        *)
            demo_profile=$record
            demo_state=publishing
            if [ -f "$record/connection.json" ] && [ -f "$record/embedded-network.json" ]; then demo_state=ready; fi ;;
    esac
}

check_local_demo_profile() {
    have_python || die "Python 3 is required to save the local Headscale profile."
    local dir
    dir=$(desktop_dir)
    read_local_demo_profile
    if [ -f "$dir/connection.json" ] || [ -f "$dir/embedded-network.json" ] ||
            [ -f "$dir/embedded-network.key" ] || [ -f "$dir/owner-invite" ]; then
        [ "$demo_profile" = "$dir" ] ||
            die "The desktop profile is already in use. Set SUBSPACE_DESKTOP_DIR to a new folder for this demo."
    fi
    if [ "$demo_state" = publishing ]; then
        [ "$demo_profile" = "$dir" ] || die 'Retry with the desktop profile already reserved for this demo.'
    fi
}

local_demo_forward() {
    local port
    port=$(cat "$state/local-demo-port")
    # Reuse Lima's managed, host-key-verified SSH master. It forwards only
    # coordinator HTTPS and DERP. API and IRC TCP stay on the overlay.
    ssh_opts
    if ! curl --noproxy '*' --silent --fail --max-time 3 --cacert "$state/control.crt" \
        "https://127.0.0.1:$port/health" >/dev/null; then
        ssh -O forward -o ExitOnForwardFailure=yes -L "127.0.0.1:$port:127.0.0.1:$port" "${ssh_args[@]}"
    fi
    curl --noproxy '*' --fail --silent --show-error --max-time 10 --retry 5 --retry-connrefused --retry-delay 1 \
        --cacert "$state/control.crt" \
        "https://127.0.0.1:$port/health" >/dev/null
}

prepare_local_demo() {
    # Add setup's options for the local demo's network to passthrough: its saved port, and the desktop key and owner
    # invite this desktop profile still needs.
    local dir
    dir=$(desktop_dir)
    install -d -m 0700 "$dir"
    if [ ! -f "$state/local-demo-port" ]; then
        python3 - "$state/local-demo-port" <<'PY' || die 'Could not choose a port for the local demo.'
import os
import socket
import sys

while True:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        if 20000 <= port <= 59999:
            saved = open(sys.argv[1], "x")
            try:
                with saved:
                    saved.write(f"{port}\n")
            except OSError:
                os.unlink(sys.argv[1])
                raise
            break
PY
        demo_port_reservation=$state/local-demo-port
    fi
    passthrough+=(--demo-network-port "$(cat "$state/local-demo-port")")
    if [ ! -f "$dir/embedded-network.json" ] || [ -f "$dir/embedded-network.key" ]; then
        passthrough+=(--demo-desktop-key)
    fi
    if [ ! -f "$dir/embedded-network.json" ] || [ -f "$dir/owner-invite" ]; then
        passthrough+=(--demo-owner-invite)
    fi
}

finish_local_demo() {
    local dir port
    dir=$(desktop_dir)
    port=$(cat "$state/local-demo-port")
    write_private "$state/local-demo-profile" 0600 printf '%s\n' publishing "$dir" ||
        die 'Could not reserve the desktop profile for the local demo.'
    python3 - "$dir" "$state" "$port" "$1" <<'PY'
import ipaddress
import json
import sys
from pathlib import Path
from tempfile import NamedTemporaryFile

profile, state, port, receipt = sys.argv[1:]
profile, state = Path(profile), Path(state)
result = json.loads(Path(receipt).read_text(encoding="utf-8"))
address = str(ipaddress.IPv4Address(result["address"]))

def write(path, text):
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as output:
        output.write(text)
    Path(output.name).replace(path)

ca_pem = result["fleetCA"]
write(state / "ca.crt", ca_pem)
write(state / "control.crt", result["controlCA"])
for key, name in (("desktop-key", "embedded-network.key"), ("owner-invite", "owner-invite")):
    if key in result:
        write(profile / name, result[key])
write(profile / "embedded-network.json", json.dumps({
    "control_url": f"https://127.0.0.1:{port}",
    "control_ca_pem": result["controlCA"],
    "api_ca_pem": ca_pem,
    "irc_ca_pem": ca_pem,
    "api_address": address,
    "irc_host": "127.0.0.1",
    "irc_port": 6697,
    "irc_address": address,
    "owner_invite_file": "owner-invite",
}, indent=2) + "\n")
write(profile / "connection.json", json.dumps({"api_url": "https://api.subspace.test", "identity_provider": "pairing"}) + "\n")
PY
    rm -f "$state/api.crt" "$state/irc.crt"
    write_fleet_universe
    local_demo_forward
    write_private "$state/local-demo-profile" 0600 printf '%s\n' ready "$dir" || die 'Could not mark the local demo ready.'
    say "The local demo is ready. Start Subspace to pair the owner and open the demo workspace."
    note "Desktop profile: $dir"
}

do_providers() {
    load_target
    local provider port=
    if [ "${passthrough[0]:-}" != login ]; then
        vm sudo -n subspace-setup providers status || true
        return
    fi
    provider=${passthrough[1]:-}
    case $provider in claude) port=54545 ;; codex) port=1455 ;; esac
    ssh_opts
    if [ -n "$port" ]; then
        say "Forwarding port $port so the $provider login can finish in your browser."
        ssh -t -o ExitOnForwardFailure=yes -o ControlMaster=no -o ControlPath=none \
            -L "$port:127.0.0.1:$port" "${ssh_args[@]}" sudo subspace-setup providers login "$provider"
    else
        vm_tty sudo subspace-setup providers login "$(quote_args "$provider")"
    fi
}

# Whether the subspace plugin is installed and enabled for this user in Claude Code or Codex ($1), checked with
# node ($2). Claude Code lists plugins as an array of {id: "name@marketplace", scope, enabled}, Codex as
# {installed: [{name, enabled}]}.
has_plugin() {
    command -v "$1" >/dev/null 2>&1 || return 1
    "$1" plugin list --json 2>/dev/null | "$2" -e '
const data = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
const plugins = Array.isArray(data) ? data : data.installed ?? [];
process.exit(plugins.some(({id, name, scope, enabled}) => enabled === true && (scope ?? "user") === "user"
    && (name ?? String(id).split("@")[0]) === "subspace") ? 0 : 1);' 2>/dev/null
}

do_skills() {
    # Local agents (Claude Code, Claude Desktop, Codex, OpenCode) on this computer: skills, helpers and MCP.
    local agents='' person='' agent bin=$home/bin node version major describe mcp sign_in hosted i=0 opencode_apps=''
    local desktop_dir helper plugin
    # The helpers are Node.js modules with no dependencies; they need Node.js 22 or later.
    node=$(command -v node) ||
        die "The skills' helpers need Node.js 22 or later. Install it (https://nodejs.org, or brew install node) and run this again."
    version=$("$node" --version 2>/dev/null) || version=
    major=${version#v}
    major=${major%%.*}
    case $major in ''|*[!0-9]*) major=0 ;; esac
    [ "$major" -ge 22 ] ||
        die "The skills' helpers need Node.js 22 or later, and $node is ${version:-not working}. Install a current Node.js (https://nodejs.org) and run this again."
    describe=$("$node" "$root/agent-skills/bin/subspace_token.mjs" --describe) || return 1
    read -r mcp sign_in hosted < <("$node" -e '
const settings = JSON.parse(process.argv[1]);
console.log(settings.mcp_url, settings.sign_in, settings.hosted);' "$describe" 2>/dev/null) || true
    case $hosted in
        true|false) ;;
        *) die "The token helper described this computer's settings in a form this installer does not know: $describe" ;;
    esac
    if [ "$hosted" = false ]; then
        load_target
        [ -f "$state/summary.env" ] || die "Install the fleet first."
    fi
    while [ $i -lt ${#passthrough[@]} ]; do
        case ${passthrough[$i]} in
            --agents) i=$((i + 1)); agents=${passthrough[$i]:-} ;;
            --name) i=$((i + 1)); person=${passthrough[$i]:-} ;;
            --opencode-mcp-apps) opencode_apps=1 ;;
            *) die "Unknown skills option ${passthrough[$i]}." ;;
        esac
        i=$((i + 1))
    done
    # Claude Desktop is not on PATH: it is found by its settings folder.
    case $os in
        Darwin) desktop_dir="$HOME/Library/Application Support/Claude" ;;
        *) desktop_dir=${XDG_CONFIG_HOME:-$HOME/.config}/Claude ;;
    esac
    if [ -z "$agents" ]; then
        for agent in claude codex opencode; do
            command -v "$agent" >/dev/null 2>&1 && agents="$agents${agents:+,}$agent"
        done
        [ -d "$desktop_dir" ] && agents="$agents${agents:+,}claude-desktop"
        [ -n "$agents" ] || die "No Claude Code, Claude Desktop, Codex or OpenCode found. Pass --agents to choose."
    fi
    if [ -n "$opencode_apps" ]; then
        case ,$agents, in
            *,opencode,*) ;;
            *) die "--opencode-mcp-apps goes with the opencode agent." ;;
        esac
    fi
    if [ -z "$person" ] && [ -f "$home/agents.env" ]; then
        person=$(sed -n 's/^SUBSPACE_HUMAN_NAME=//p' "$home/agents.env")
    fi
    if [ -z "$person" ] && [ -f "$state/summary.env" ]; then
        person=$(sed -n 's/^SUBSPACE_ADMIN_ACCOUNT=//p' "$state/summary.env")
    fi
    [ "$hosted" = false ] || [ -n "$person" ] || die "Pass --name for the person these agents act for."
    mkdir -p "$bin"
    install -m 0755 "$root"/agent-skills/bin/*.mjs "$bin/"
    helper=$bin/subspace_token.mjs
    printf 'SUBSPACE_TARGET=%s\nSUBSPACE_HUMAN_NAME=%s\n' "$target" "$person" > "$home/agents.env"
    say "Local agents will sign in as you and mark their messages 'on behalf of $person (<model>)'."
    local IFS_save=$IFS dest
    # Every agent runs the helper as a local MCP server that forwards to the API with a fresh token. The
    # registration pins the MCP URL, so the helper refuses to send a token after agent.json moves to another API.
    IFS=,
    for agent in $agents; do
        IFS=$IFS_save
        case $agent in
            claude) dest=$HOME/.claude/skills ;;
            # Claude Desktop has no skills folder; the MCP server's instructions carry the essential rules.
            claude-desktop) dest= ;;
            codex) dest=${CODEX_HOME:-$HOME/.codex}/skills ;;
            opencode) dest=${XDG_CONFIG_HOME:-$HOME/.config}/opencode/skills ;;
            *) die "Unknown agent $agent (use claude, claude-desktop, codex or opencode)." ;;
        esac
        # The plugin brings the same skills, so a copy here would show each of them twice.
        plugin=false
        case $agent in claude|codex) if has_plugin "$agent" "$node"; then plugin=true; fi ;; esac
        if [ -n "$dest" ]; then
            rm -rf "$dest/subspace-irc" "$dest/subspace-evidence" "$dest/subspace-tracker"
            if [ "$plugin" = false ]; then
                mkdir -p "$dest"
                cp -R "$root/agent-skills/skills/subspace-irc" "$root/agent-skills/skills/subspace-evidence" \
                    "$root/agent-skills/$agent/subspace-tracker" "$dest/"
            fi
        fi
        case $agent in
            claude)
                if command -v claude >/dev/null 2>&1; then
                    claude mcp remove --scope user subspace >/dev/null 2>&1 || true
                    # The plugin runs its own server, which reads the settings this command saves.
                    [ "$plugin" = true ] || claude mcp add-json --scope user subspace "$("$node" -e '
console.log(JSON.stringify({type: "stdio", command: process.argv[1], args: process.argv.slice(2)}));' \
                        -- "$node" "$helper" --mcp-stdio --mcp-endpoint "$mcp")" >/dev/null
                fi ;;
            claude-desktop)
                if "$node" - "$desktop_dir/claude_desktop_config.json" "$node" "$helper" "$mcp" <<'JS'
const fs = require("node:fs"), path = require("node:path");
const [given, node, helper, url] = process.argv.slice(2);
try {
    const file = fs.existsSync(given) ? fs.realpathSync(given) : path.resolve(given);
    const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
    const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
    if (isObject(config) && !("mcpServers" in config)) config.mcpServers = {};
    if (!isObject(config) || !isObject(config.mcpServers)) {
        throw new Error("claude_desktop_config.json needs a JSON object with an mcpServers object.");
    }
    config.mcpServers.subspace = {command: node, args: [helper, "--mcp-stdio", "--mcp-endpoint", url]};
    fs.mkdirSync(path.dirname(file), {recursive: true});
    const tmp = path.join(path.dirname(file), `.claude_desktop_config.${process.pid}.new`);
    try {
        fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", {mode: 0o600, flag: "wx"});
        if (fs.existsSync(file)) fs.chmodSync(tmp, fs.statSync(file).mode & 0o777);
        fs.renameSync(tmp, file);
    } finally {
        fs.rmSync(tmp, {force: true});
    }
} catch (error) {
    console.error(`    ${error.message}`);
    process.exit(1);
}
JS
                then
                    say "Registered Subspace in Claude Desktop. Quit and reopen Claude Desktop to load it."
                else
                    note "Could not edit claude_desktop_config.json. Add mcpServers.subspace by hand; see agent-skills/README.md."
                fi ;;
            codex)
                if command -v codex >/dev/null 2>&1; then
                    codex mcp remove subspace >/dev/null 2>&1 || true
                    codex mcp add subspace -- "$node" "$helper" --mcp-stdio --mcp-endpoint "$mcp" >/dev/null
                fi ;;
            opencode)
                version=
                if [ -n "$opencode_apps" ] && command -v opencode >/dev/null 2>&1; then
                    version=$(opencode --version 2>/dev/null | head -n 1) || version=
                fi
                "$node" - "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/opencode.json" "$node" "$helper" "$mcp" \
                    "$opencode_apps" "$version" <<'JS' ||
const fs = require("node:fs"), path = require("node:path");
const [file, node, helper, url, apps, version] = process.argv.slice(2);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
try {
    const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {$schema: "https://opencode.ai/config.json"};
    if (isObject(config) && !("mcp" in config)) config.mcp = {};
    if (!isObject(config) || !isObject(config.mcp)) throw new Error("opencode.json has no mcp object.");
    config.mcp.subspace = {type: "local", command: [node, helper, "--mcp-stdio", "--mcp-endpoint", url], enabled: true};
    // Opt-in only: OpenCode 2.5.0 added experimental.mcp_apps; an older OpenCode may refuse a setting it does not know.
    const found = /([0-9]+)\.([0-9]+)\.([0-9]+)/.exec(version);
    if (apps && found && (Number(found[1]) < 2 || (Number(found[1]) === 2 && Number(found[2]) < 5))) {
        console.log(`    OpenCode ${found[0]} has no MCP Apps setting (it needs 2.5.0 or later), so it was left off.`);
    } else if (apps) {
        if (!("experimental" in config)) config.experimental = {};
        if (!isObject(config.experimental)) throw new Error("experimental in opencode.json is not an object.");
        config.experimental.mcp_apps = true;
        console.log("    Turned on OpenCode's experimental MCP Apps views (experimental.mcp_apps) for its desktop app.");
    }
    fs.mkdirSync(path.dirname(file), {recursive: true});
    const tmp = file + "." + process.pid + ".new";
    try {
        fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", {mode: 0o600, flag: "wx"});
        if (fs.existsSync(file)) fs.chmodSync(tmp, fs.statSync(file).mode & 0o777);
        fs.renameSync(tmp, file);
    } finally {
        fs.rmSync(tmp, {force: true});
    }
} catch (error) {
    console.error(`    ${error.message}`);
    process.exit(1);
}
JS
                    note "Could not edit opencode.json (comments?). Add mcp.subspace by hand; see agent-skills/README.md." ;;
        esac
        case $plugin,$agent in
            true,claude) say "Claude Code has the subspace plugin, which brings the Subspace skills and MCP server."
                note "The plugin's server uses the plugin's API address when one is set: leave it blank, or set it to ${mcp%/mcp}." ;;
            true,codex) say "Codex has the subspace plugin, which brings the Subspace skills. The MCP server is registered with codex mcp, which offers all of its tools." ;;
            *) [ -z "$dest" ] || say "Installed the Subspace skills for $agent in $dest." ;;
        esac
        IFS=,
    done
    IFS=$IFS_save
    case $sign_in in
        pairing) note "Complete device pairing in Subspace Desktop, then check: node \"$helper\" --me" ;;
        workos) note "Sign in once: node \"$helper\" --login" ;;
        entra) note "Check your sign-in: node \"$helper\" --me (it names the az login command if the Azure CLI needs one)" ;;
        dev)
            if [ "$hosted" = false ]; then
                note "Keep the tunnel running: ./install.sh tunnel --target $target --background"
            else
                note "Check your sign-in: node \"$helper\" --me"
            fi ;;
    esac
}

case $command in
    install) do_install ;;
    skills) do_skills ;;
    providers) do_providers ;;
    irc-server) do_irc_server ;;
    tunnel) do_tunnel ;;
    desktop)
        if [ -n "$agentsview_url" ] && [ -z "$requested_target" ]; then
            write_agentsview; exit 0
        fi
        # The saved IRC route is read under this target's lock, then held with the IRC server's (lock_routed_targets).
        lock_routed_targets
        load_target
        if [ -f "$state/local-demo-port" ]; then
            read_local_demo_profile
            [ "$demo_state" != publishing ] || die 'Retry the local demo install to finish publishing its desktop profile.'
            [ "$demo_state" = ready ] ||
                die "This demo needs its Desktop profile. Rerun the installer with --local-demo."
            local_demo_forward
            note "Paired Desktop profile: $demo_profile"
            exit 0
        fi
        if [ -n "$agentsview_url" ]; then read_summary; write_agentsview; fi
        if grep -q '^SUBSPACE_STARGATE_API=1' "$state/summary.env" 2>/dev/null && vm true 2>/dev/null; then
            write_private "$state/stargate-api.token" 0600 vm sudo -n subspace-setup stargate-token || true
        fi
        commit_irc_route desktop
        write_desktop_config ;;
    ssh) load_target; ssh_opts; do_ssh ${passthrough[@]+"${passthrough[@]}"} ;;
    audit) load_target; vm_fresh sudo -n subspace-setup audit ;;
    status)
        load_target
        cat "$state/target.env"
        if [ "$KIND" = lima ]; then limactl list "$VM"; fi
        vm_fresh sudo -n subspace-setup status ;;
    stop|start)
        take_target_locks "$target"
        load_target
        [ "$KIND" = lima ] || die "Only local VMs can be stopped or started here."
        limactl "$command" "$VM"
        if [ "$command" = start ] && [ -f "$state/local-demo-port" ]; then
            read_local_demo_profile
            if [ "$demo_state" = ready ]; then local_demo_forward; fi
        fi ;;
    destroy)
        take_target_locks "$target"
        load_target
        [ "$KIND" = lima ] || die "Delete remote VMs with your cloud provider. This only removes local VMs."
        interactive || die "destroy asks for confirmation; run it in a terminal."
        printf 'Type the VM name (%s) to delete it and its saved credentials: ' "$VM"
        read -r answer
        [ "$answer" = "$VM" ] || die "Not deleted."
        limactl delete --force "$VM"
        rm -rf "$state"
        say "Deleted $VM." ;;
esac
