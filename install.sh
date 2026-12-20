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
payload_dir=/opt/subspace/bootstrap
setup_cmd=/opt/subspace/bootstrap/subspace-installer/vm/setup.sh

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
passthrough=()
transient=()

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

run_only_file() {
    # The local file for one of the run-only options, by the option's name without --...-file.
    case $1 in
        irc-operator-password) printf '%s' "$irc_operator_password_file" ;;
        irc-operator-account-password) printf '%s' "$irc_operator_account_password_file" ;;
        api-enrolment-token) printf '%s' "$api_enrolment_token_file" ;;
    esac
}

remove_transient() {
    # The EXIT trap's cleanup: remove this run's own copies from the VM, once.
    (( ${#transient[@]} )) || return 0
    local -a dirs=("${transient[@]}")
    transient=()
    vm sudo -n rm -rf "${dirs[@]}" 2>/dev/null ||
        note "Remove ${dirs[*]} on the VM by hand: they hold this run's copies, such as the IRC operator's password."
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

vm_fresh() {
    # A new SSH connection, never a shared control master: proves new logins still work.
    ssh_opts
    ssh -o BatchMode=yes -o ControlMaster=no -o ControlPath=none -o ConnectTimeout=20 "${ssh_args[@]}" "$@"
}

quote_args() {
    local out='' arg
    for arg in "$@"; do out="$out $(printf '%q' "$arg")"; done
    printf '%s' "$out"
}

# Local VM (Lima) ------------------------------------------------------------

lima_install() {
    command -v limactl >/dev/null 2>&1 && return 0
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
    {
        printf 'Host subspace-target\n'
        printf '  HostName %s\n  User %s\n  Port %s\n' "$host" "$user" "$ssh_port"
        if [ -n "$identity" ]; then printf '  IdentityFile "%s"\n  IdentitiesOnly yes\n' "$identity"; fi
        if [ -n "$ssh_proxy" ]; then printf '  ProxyCommand %s\n' "$ssh_proxy"; fi
        printf '  UserKnownHostsFile "%s"\n  GlobalKnownHostsFile none\n' "$state/known_hosts"
        printf '  StrictHostKeyChecking yes\n  ForwardAgent no\n  ForwardX11 no\n'
        printf '  ServerAliveInterval 30\n  ServerAliveCountMax 3\n'
        printf '  ControlMaster auto\n  ControlPath "%s/cm/%%C"\n  ControlPersist 60\n' "$home"
    } > "$state/ssh_config"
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

payload_origin() {
    local LC_ALL=C
    local url clean visible='^[!-~]+$' https='^https://([^/]*@)?((\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+)(:[0-9]+)?/[!-~]*)$'
    IFS= read -r -d '' url < <(git config --null --get-all remote.origin.url 2>/dev/null) || return 1
    clean=${url%%[?#]*}
    [[ $url != *[[:cntrl:]]* && $clean =~ $visible && $clean =~ $https ]] || return 1
    printf 'https://%s\n' "${BASH_REMATCH[2]}"
}

snapshot_git() {
    local directory=$1
    shift
    git --literal-pathspecs --git-dir="$directory" --work-tree=. "$@"
}

snapshot_paths() {
    local path private
    local list=$1
    shift
    git ls-files -z --cached --others --exclude-standard -- "$@" > "$list" || die 'Could not list the installer payload.'
    while IFS= read -r -d '' path; do
        if [[ ! -L $path ]]; then
            [[ -e $path ]] || continue  # Tracked deletions are absent from the new tree.
            [[ -f $path ]] || die "Unsupported installer payload entry: $path"
            private=$(find "$path" -prune ! -perm -004 -print) || die "Could not check installer payload mode: $path"
            [[ -z $private ]] || die "Installer payload file is not world-readable: $path"
        fi
        printf '%s\0' "$path"
    done < "$list"
}

send_payload() {
    # send_payload [DIR]: the installer goes to /opt/subspace/bootstrap, or DIR for a dry run.
    local destination=${1:-$payload_dir}
    local -a paths=(subspace-installer subspace-api subspace-web subspace-irc scripts/local-stack agent-skills)
    say "Copying the installer to $destination on the VM."
    (
        local commit='' origin repo=null commit_json=null dirty=null source_b64 scratch tree objects format receiver previous current
        local -a format_arg=() tar_opts=()
        scratch=$(mktemp -d)
        # shellcheck disable=SC2064
        trap "rm -rf -- '$scratch'" EXIT
        unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
        cd "$root"
        # A release archive can sit inside somebody else's checkout.
        if [ -e .git ]; then
            [ "$(git rev-parse --is-inside-work-tree)" = true ] || die 'Could not read the installer Git checkout.'
            commit=$(git rev-parse --verify 'HEAD^{commit}' 2>/dev/null) || commit=
            objects=$(git rev-parse --git-path objects) || die 'Could not locate the checkout objects.'
            [[ $objects = /* ]] || objects=$root/$objects
            format=$(git rev-parse --show-object-format) || die 'Could not determine the checkout object format.'
            case $format in sha1|--show-object-format) ;; *) format_arg=("--object-format=$format");; esac
            git init -q --bare --template= ${format_arg[@]+"${format_arg[@]}"} "$scratch/git" || die 'Could not initialise the payload snapshot.'
            mkdir -p "$scratch/git/info"
            printf '%s\n' "$objects" > "$scratch/git/objects/info/alternates"
            # The scratch index and archive use working bytes, even when project attributes request conversions.
            printf '%s\n' '* -text -crlf -filter -ident -working-tree-encoding -export-ignore -export-subst' > "$scratch/git/info/attributes"
            if [ -n "$commit" ]; then
                commit_json=$(json_string "$commit")
                if origin=$(payload_origin); then repo=$(json_string "$origin"); fi
            fi
            snapshot_paths "$scratch/selected" "${paths[@]}" > "$scratch/paths"
            snapshot_git "$scratch/git" add -f --pathspec-from-file="$scratch/paths" --pathspec-file-nul || die 'Could not stage the installer payload.'
            tree=$(snapshot_git "$scratch/git" write-tree) || die 'Could not snapshot the installer payload.'
            receiver=$(snapshot_git "$scratch/git" cat-file blob "$tree:subspace-installer/lib/receive-payload.sh" |
                tr -d '\r' | base64 | tr -d '\r\n') || die 'The installer snapshot has no payload receiver.'
            snapshot_git "$scratch/git" archive --format=tar.gz -o "$scratch/payload.tgz" "$tree" || die 'Could not package the installer.'
            if [ -n "$commit" ]; then
                previous=$(git ls-tree "$commit" -- "${paths[@]}") || die 'Could not read the committed payload tree.'
                current=$(snapshot_git "$scratch/git" ls-tree "$tree" -- "${paths[@]}") || die 'Could not read the snapshot tree.'
                if [[ $previous == "$current" ]]; then dirty=false; else dirty=true; fi
            fi
        else
            if tar --help 2>&1 | grep -q -- '--no-xattrs'; then tar_opts+=(--no-xattrs); fi
            if tar --help 2>&1 | grep -q -- '--no-mac-metadata'; then tar_opts+=(--no-mac-metadata); fi
            COPYFILE_DISABLE=1 tar ${tar_opts[@]+"${tar_opts[@]}"} --exclude node_modules --exclude .data --exclude .env \
                --exclude subspace-web/dist -czf "$scratch/payload.tgz" "${paths[@]}" || die 'Could not package the installer.'
            receiver=$(tar -xOzf "$scratch/payload.tgz" subspace-installer/lib/receive-payload.sh |
                tr -d '\r' | base64 | tr -d '\r\n') || die 'The installer archive has no payload receiver.'
        fi
        # Base64 keeps the source record a single shell-safe SSH argument.
        source_b64=$(printf '{"repo":%s,"commit":%s,"localChanges":%s}\n' "$repo" "$commit_json" "$dirty" | base64 | tr -d '\n')
        # Send only a shell-safe loader and Base64 operands; stdin stays the binary archive.
        # shellcheck disable=SC2016
        vm sudo -n bash -c "'IFS=; set -f; s=\$(base64 -d <<<\$1) && exec bash -c \$s bash \$2 \$3'" bash "$receiver" "$destination" "$source_b64" < "$scratch/payload.tgz" ||
            die 'Could not copy the installer to the VM and unpack it.'
    )
}

on_target() {
    # on_target NAME command...: run one of this script's functions against another saved target.
    # shellcheck disable=SC2030
    ( state=$home/targets/$1; shift; load_target; "$@" )
}

fetch_private() {
    # fetch_private FILE command...: save a remote command's output as an owner-only file.
    local file=$1
    shift
    ( umask 077; vm "$@" > "$file.new" ) && mv -f "$file.new" "$file" && chmod 600 "$file"
}

confirm_lockdown() {
    say "Confirming the lockdown over a new SSH connection."
    if vm_fresh sudo -n subspace-setup lockdown confirm "${SUBSPACE_LOCKDOWN_ID:-}"; then
        return 0
    fi
    note "A new SSH connection failed, so the change rolls back automatically within 3 minutes."
    note "Check the VM's firewall and SSH settings (INSTALL.md, 'If you get locked out'), then rerun."
    return 1
}

require_private() {
    # Keep the lockdown only once a fresh SSH connection works, then require a passing audit.
    local status report
    if [ "${SUBSPACE_LOCKDOWN:-1}" = 0 ]; then
        say "WARNING: setup ran with --no-lockdown, so this VM has no lockdown firewall or SSH hardening."
        report=$(vm sudo -n subspace-setup audit 2>&1) || printf '%s\n' "$report" | grep '^FAIL' >&2 || true
        return 0
    fi
    status=$(vm sudo -n subspace-setup lockdown status 2>&1) || die "Could not read the lockdown status on the VM."
    case $status in
        *PENDING*) confirm_lockdown || die "The lockdown was not confirmed, so setup is not finished." ;;
    esac
    status=$(vm sudo -n subspace-setup lockdown status 2>&1) || die "Could not read the lockdown status on the VM."
    case $status in
        *PENDING*|*'firewall: NOT loaded'*) die "The lockdown is not in place: $status" ;;
    esac
    case $status in
        *'firewall: loaded'*) ;;
        *) die "The lockdown firewall is not loaded on the VM." ;;
    esac
    case $status in
        *'boot: confirmed'*) ;;
        *) die "The lockdown is not confirmed, so the VM would boot without it." ;;
    esac
    if [ -n "${SUBSPACE_LOCKDOWN_ID:-}" ]; then
        case $status in
            *"(ID $SUBSPACE_LOCKDOWN_ID)"*) ;;
            *) die "The lockdown change $SUBSPACE_LOCKDOWN_ID rolled back before it was confirmed. Run the installer again." ;;
        esac
    fi
    if ! report=$(vm sudo -n subspace-setup audit 2>&1); then
        printf '%s\n' "$report" | grep '^FAIL' >&2 || true
        die "Setup finished, but the privacy audit failed. Fix the FAIL lines, then run the installer again."
    fi
    say "The lockdown is confirmed and the privacy audit passed."
}

read_summary() {
    [ -f "$state/summary.env" ] || die "No fleet summary yet; run the install first."
    SUBSPACE_PORTS='' SUBSPACE_IRC_MODE='' SUBSPACE_STARGATE_API='' SUBSPACE_FLEET_NAME='' SUBSPACE_FLEET_SLUG=''
    SUBSPACE_ADMIN_ACCOUNT='' SUBSPACE_CHANNELS='' SUBSPACE_IRC_HOST='' SUBSPACE_IRC_PORT=''
    SUBSPACE_AGENTSVIEW='' SUBSPACE_AGENTSVIEW_PORT='' SUBSPACE_PREVIEW_URL=''
    SUBSPACE_LOCKDOWN='' SUBSPACE_LOCKDOWN_ID='' SUBSPACE_FLEET_UNIVERSE=''
    local key value
    while IFS='=' read -r key value; do
        case $key in
            *[!A-Z_]*|'') continue ;;
            SUBSPACE_*) eval "$key=\$value" ;;
        esac
    done < "$state/summary.env"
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
    local id name host port tls password ca channels='' channel
    for channel in $SUBSPACE_CHANNELS; do channels="$channels${channels:+, }$(json_string "$channel")"; done
    if [ -n "$IRC_TARGET" ] && [ -f "$home/targets/$IRC_TARGET/hq-$SUBSPACE_ADMIN_ACCOUNT" ]; then
        channels="$channels${channels:+, }$(json_string '#org-hq')"
    fi
    if [ "$SUBSPACE_IRC_MODE" = remote ]; then
        id=$IRC_TARGET name="Shared IRC ($SUBSPACE_IRC_HOST)" host=$SUBSPACE_IRC_HOST port=$SUBSPACE_IRC_PORT tls=true
        password=$home/targets/$IRC_TARGET/$SUBSPACE_ADMIN_ACCOUNT.password
        ca=$home/targets/$IRC_TARGET/ca.pem
    else
        id=$SUBSPACE_FLEET_SLUG name="$SUBSPACE_FLEET_NAME (fleet VM)" host=127.0.0.1 port=6667 tls=false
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
    read_summary
    write_fleet_universe
    write_agentsview_visibility
    IRC_TARGET=${IRC_TARGET:-}
    if [ "$SUBSPACE_IRC_MODE" = remote ] && [ -z "$IRC_TARGET" ]; then
        [ -f "$state/irc-target" ] && IRC_TARGET=$(cat "$state/irc-target")
    fi
    if [ -n "$IRC_TARGET" ] && ! grep -qsFx "SUBSPACE_IRC_HOST=$SUBSPACE_IRC_HOST" "$home/targets/$IRC_TARGET/summary.env"; then
        IRC_TARGET=  # The fleet moved to another IRC server: its saved password and CA no longer apply.
        rm -f "$state/irc-target"
    fi
    if [ "$SUBSPACE_IRC_MODE" = remote ] && [ -z "$IRC_TARGET" ]; then
        say "This fleet uses an IRC server this installer does not manage ($SUBSPACE_IRC_HOST:$SUBSPACE_IRC_PORT)."
        note "In the desktop, add it under Settings > Channels > Add network: that host and port with TLS,"
        note "your IRC account '$SUBSPACE_ADMIN_ACCOUNT' and the password that server's operator gave you."
        write_fleet_console
        return
    fi
    local dir file entry
    dir=$(desktop_dir)/irc
    file=$dir/config.json
    entry=$(network_entry)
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

do_install() {
    if "$local_demo"; then
        [ "$mode" != remote ] && [ -z "$irc_target$api_target$database_url_file" ] ||
            die "--local-demo requires a local VM with its own API, database and IRC."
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

    # A Subspace API on another host (--api-url, passed to setup) replaces another fleet's API, so a saved
    # --api-target from an earlier run is set aside, and forgotten once a real run succeeds.
    local hosted=false arg
    for arg in ${passthrough[@]+"${passthrough[@]}"}; do case $arg in --api-url|--api-url=*) hosted=true ;; esac; done
    if [ -z "$api_target" ] && [ -f "$state/api-target" ]; then
        if "$hosted"; then
            note "Leaving out the saved --api-target $(cat "$state/api-target"): --api-url names this fleet's API now."
        else
            api_target=$(cat "$state/api-target")
        fi
    fi
    if [ -n "$api_target" ]; then
        [ "$api_target" != "$target" ] || die "--api-target must name another fleet."
        grep -qs '^SUBSPACE_API=1$' "$home/targets/$api_target/summary.env" ||
            die "No fleet '$api_target' with a Subspace API. Install that fleet first, without --no-api."
        on_target "$api_target" vm sudo -n subspace-setup register-fleet --check ||
            die "The Subspace API on '$api_target' cannot register this fleet; nothing was changed."
        passthrough+=(--shared-api-target)
    fi
    # subspace-setup --dry-run changes nothing on the VM: the files it is given go to a scratch directory that
    # is removed afterwards, never over the inputs (such as the database URL) that the next real run uses.
    local dry_run=false inputs=/root/fleet
    for arg in ${passthrough[@]+"${passthrough[@]}"}; do
        if [ "$arg" = --dry-run ]; then dry_run=true; inputs=/root/subspace-setup-dry-run; fi
    done
    if "$local_demo"; then
        if [ "$KIND" != lima ] || "$hosted"; then
            die "--local-demo requires a local VM with its own API."
        fi
        passthrough+=(--local-demo)
        if ! "$dry_run"; then check_local_demo_profile; fi
    elif [ -f "$state/local-demo-port" ]; then
        die "Rerun this target with --local-demo."
    fi
    # Directories on the VM that hold this run's own copies (a dry run's files, the IRC operator's passwords),
    # removed when the run ends, however it ends.
    transient=()
    trap remove_transient EXIT
    "$dry_run" && transient+=("$inputs")
    # A Subspace API on another host excludes another fleet's API and a database here.
    if "$hosted"; then
        [ -z "$api_target" ] || die "--api-url names the fleet's API, so --api-target does not apply."
        [ -z "$database_url_file" ] || die "--api-url uses an API on another host, which keeps its own database: leave out --database-url-file."
    else
        [ -z "$api_enrolment_token_file" ] || die "--api-enrolment-token-file goes with --api-url."
    fi
    if [ -n "$irc_target" ]; then
        [ -f "$home/targets/$irc_target/summary.env" ] || die "No shared IRC server '$irc_target'. Run ./install.sh irc-server first."
        local irc_host irc_port self_signed ca_source ca_digest ca_target
        irc_host=$(sed -n 's/^SUBSPACE_IRC_HOST=//p' "$home/targets/$irc_target/summary.env")
        irc_port=$(sed -n 's/^SUBSPACE_IRC_PORT=//p' "$home/targets/$irc_target/summary.env")
        self_signed=$(sed -n 's/^SUBSPACE_IRC_SELF_SIGNED=//p' "$home/targets/$irc_target/summary.env")
        passthrough+=(--irc remote --irc-host "$irc_host" --irc-port "$irc_port")
        if grep -qs '^SUBSPACE_IRC_CERTIFICATE_SEEDS=1$' "$home/targets/$irc_target/summary.env"; then
            passthrough+=(--managed-shared-irc)
        else
            passthrough+=(--irc-auth password)
        fi
        if [ "$self_signed" = 1 ]; then
            ca_source=$home/targets/$irc_target/ca.pem
            if [ "$os" = Darwin ]; then ca_digest=$(shasum -a 256 < "$ca_source"); else ca_digest=$(sha256sum < "$ca_source"); fi
            ca_digest=${ca_digest%% *}
            ca_target=$inputs/irc-ca-$ca_digest.pem
            # A rejected setup must leave the previous IRC endpoint's trust anchor intact.
            vm sudo -n sh -c "'umask 077; mkdir -p $inputs; cat > $ca_target.new && mv -f $ca_target.new $ca_target'" < "$ca_source" ||
                die "Could not copy the IRC certificate to the VM."
            passthrough+=(--irc-ca "$ca_target")
        else
            passthrough+=(--irc-ca '')
        fi
    fi

    if [ -n "$database_url_file" ]; then
        # The URL holds the database's password: it travels over SSH on stdin, never in a command line.
        [ -f "$database_url_file" ] && [ -r "$database_url_file" ] || die "Cannot read --database-url-file $database_url_file."
        local perms
        if [ "$os" = Darwin ]; then perms=$(stat -f %Lp "$database_url_file"); else perms=$(stat -c %a "$database_url_file"); fi
        case $perms in [0-7]00) ;; *) die "--database-url-file $database_url_file must be private to you: chmod 600 it." ;; esac
        [ -z "$api_target" ] || die "--database-url-file runs this VM's own Subspace API, which --api-target leaves out."
        vm sudo -n sh -c "'umask 077; mkdir -p $inputs; cat > $inputs/database-url.new && mv -f $inputs/database-url.new $inputs/database-url'" < "$database_url_file" ||
            die "Could not copy the database URL to the VM."
        passthrough+=(--database-url-file "$inputs/database-url")
    fi
    if [ -n "${preview_cloudflare_credentials_file:-}" ]; then
        local preview_perms preview_remote
        [ -f "$preview_cloudflare_credentials_file" ] && [ -r "$preview_cloudflare_credentials_file" ] ||
            die "Cannot read --preview-cloudflare-credentials-file."
        if [ "$os" = Darwin ]; then
            preview_perms=$(stat -f %Lp "$preview_cloudflare_credentials_file")
        else
            preview_perms=$(stat -c %a "$preview_cloudflare_credentials_file")
        fi
        case $preview_perms in [0-7]00) ;; *) die "Set the Cloudflare publisher credentials file to mode 0600." ;; esac
        preview_remote=$(vm sudo -n sh -c "'umask 077; mkdir -p $inputs; f=\$(mktemp $inputs/preview-cloudflare.XXXXXXXX) && if cat > \"\$f\"; then printf \"%s\\n\" \"\$f\"; else rm -f \"\$f\"; exit 1; fi'" < "$preview_cloudflare_credentials_file") ||
            die "Could not copy the Cloudflare publisher credentials to the VM."
        passthrough+=(--preview-cloudflare-credentials-file "$preview_remote")
    fi
    local view_option view_file view_name view_perms view_remote
    for view_option in database reader; do
        if [ "$view_option" = database ]; then
            view_file=$agentsview_database_url_file
        else
            view_file=$agentsview_reader_url_file
        fi
        [ -n "$view_file" ] || continue
        view_name=agentsview-$view_option-url
        [ -f "$view_file" ] && [ -r "$view_file" ] || die "Cannot read --$view_name-file $view_file."
        if [ "$os" = Darwin ]; then
            view_perms=$(stat -f %Lp "$view_file")
        else
            view_perms=$(stat -c %a "$view_file")
        fi
        case $view_perms in [0-7]00) ;; *) die "Set the AgentsView URL file to mode 0600." ;; esac
        view_remote=$(vm sudo -n sh -c "'umask 077; mkdir -p $inputs; f=\$(mktemp $inputs/$view_name.XXXXXXXX) && if cat > \"\$f\"; then printf \"%s\\n\" \"\$f\"; else rm -f \"\$f\"; exit 1; fi'" < "$view_file") ||
            die "Could not copy the AgentsView $view_option URL to the VM."
        passthrough+=("--$view_name-file" "$view_remote")
    done
    if [ -n "$database_ca_file" ]; then
        [ -f "$database_ca_file" ] || die "Cannot read --database-ca-file $database_ca_file."
        vm sudo -n sh -c "'umask 077; mkdir -p $inputs; cat > $inputs/database-ca.pem.new && mv -f $inputs/database-ca.pem.new $inputs/database-ca.pem'" < "$database_ca_file" ||
            die "Could not copy the database CA certificate to the VM."
        passthrough+=(--database-ca-file "$inputs/database-ca.pem")
    fi
    # The IRC operator's passwords and the hosted API's enrolment token are for this run only: checked here,
    # copied to the VM only after the installer, never into the fleet's inputs (setup keeps what it needs), and
    # removed when the run ends.
    local operator_dir=/root/subspace-setup-operator option file name operator_perms
    "$dry_run" && operator_dir=$inputs
    for option in irc-operator-password irc-operator-account-password api-enrolment-token; do
        file=$(run_only_file "$option")
        [ -n "$file" ] || continue
        [ -f "$file" ] && [ -r "$file" ] || die "Cannot read --$option-file $file."
        if [ "$os" = Darwin ]; then operator_perms=$(stat -f %Lp "$file"); else operator_perms=$(stat -c %a "$file"); fi
        case $operator_perms in [0-7]00) ;; *) die "--$option-file $file must be private to you: chmod 600 it." ;; esac
    done

    # The dry run's installer copy goes beside its files and is removed with them, so the installed
    # /opt/subspace/bootstrap and the subspace-setup command stay as the last real run left them.
    if "$dry_run"; then send_payload "$inputs/bootstrap"; else send_payload; fi
    for option in irc-operator-password irc-operator-account-password api-enrolment-token; do
        file=$(run_only_file "$option")
        [ -n "$file" ] || continue
        name=$operator_dir/$option
        transient+=("$operator_dir")
        vm sudo -n sh -c "'umask 077; mkdir -p $operator_dir; cat > $name'" < "$file" ||
            die "Could not copy the --$option-file to the VM."
        passthrough+=("--$option-file" "$name")
    done

    local -a setup_args=(setup)
    interactive || setup_args+=(--non-interactive)
    setup_args+=(${passthrough[@]+"${passthrough[@]}"})
    local setup_status=0
    if "$dry_run"; then
        say "Running subspace-setup --dry-run on the VM from $inputs, which is removed afterwards."
        vm_tty sudo "$inputs/bootstrap/subspace-installer/vm/setup.sh" "$(quote_args "${setup_args[@]}")" || setup_status=$?
        remove_transient
        [ "$setup_status" = 0 ] || die "The dry run failed; read subspace-setup's output above."
        say "Dry run complete. Run the same command without --dry-run to install."
        return
    fi
    say "Running subspace-setup on the VM. This takes a while the first time."
    vm_tty sudo "$setup_cmd" "$(quote_args "${setup_args[@]}")" || setup_status=$?
    remove_transient
    [ "$setup_status" = 0 ] || die "subspace-setup failed on the VM; read its output above."

    fetch_private "$state/summary.env" sudo -n cat /root/fleet/summary.env
    read_summary
    require_private
    if "$local_demo"; then
        finish_local_demo
        return
    fi
    if [ "$SUBSPACE_IRC_MODE" = local ]; then
        fetch_private "$state/irc.password" sudo -n subspace-setup secret irc-admin
    elif [ -n "$irc_target" ]; then
        local bundle
        bundle=$(mktemp)
        fetch_private "$bundle" sudo -n subspace-setup irc-bundle
        say "Adding the fleet's accounts and channels to the shared IRC server '$irc_target'."
        on_target "$irc_target" vm sudo -n subspace-setup irc-server add - < "$bundle"
        rm -f "$bundle"
        on_target "$irc_target" fetch_private "$home/targets/$irc_target/$SUBSPACE_ADMIN_ACCOUNT.password" \
            sudo -n subspace-setup irc-server secret "$SUBSPACE_ADMIN_ACCOUNT"
        local hq hq_file=$home/targets/$irc_target/hq-$SUBSPACE_ADMIN_ACCOUNT
        if hq=$(on_target "$irc_target" vm sudo -n subspace-setup irc-server hq "$SUBSPACE_ADMIN_ACCOUNT" 2>/dev/null); then
            if [ "$hq" = '#org-hq' ]; then
                printf '%s\n' "$hq" > "$hq_file"
            else
                rm -f "$hq_file"
            fi
        fi
        printf '%s\n' "$irc_target" > "$state/irc-target"
    fi
    if [ "$SUBSPACE_STARGATE_API" = 1 ]; then
        fetch_private "$state/stargate-api.token" sudo -n subspace-setup stargate-token
    fi
    if [ -n "$api_target" ]; then
        local registration
        registration=$(mktemp)
        vm sudo -n subspace-setup fleet-registration > "$registration"
        say "Registering fleet '$SUBSPACE_FLEET_NAME' and its initiative with the Subspace API on '$api_target'."
        on_target "$api_target" vm sudo -n subspace-setup register-fleet - < "$registration"
        rm -f "$registration"
        printf '%s\n' "$api_target" > "$state/api-target"
    fi
    if "$hosted"; then rm -f "$state/api-target"; fi
    IRC_TARGET=$irc_target write_desktop_config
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
    note "3. Run the desktop:    make run    (it signs in to 127.0.0.1:3000 as the admin)"
    note "4. Check privacy:      ./install.sh audit --target $target"
}

do_irc_server() {
    case $mode in
        local) lima_create; load_target ;;
        remote) remote_connect ;;
        '') load_target ;;
    esac
    send_payload
    local -a args=(irc-server setup)
    interactive || args+=(--non-interactive)
    args+=(${passthrough[@]+"${passthrough[@]}"})
    vm_tty sudo "$setup_cmd" "$(quote_args "${args[@]}")"
    fetch_private "$state/summary.env" sudo -n cat /root/irc/summary.env
    read_summary
    require_private
    vm sudo -n subspace-setup irc-server ca > "$state/ca.pem"
    chmod 644 "$state/ca.pem"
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

check_local_demo_profile() {
    have_python || die "Python 3 is required to save the local Headscale profile."
    local dir
    dir=$(desktop_dir)
    if [ -f "$dir/connection.json" ] || [ -f "$dir/embedded-network.json" ]; then
        [ -f "$state/local-demo-profile" ] && [ "$(cat "$state/local-demo-profile")" = "$dir" ] ||
            die "The desktop profile is already in use. Set SUBSPACE_DESKTOP_DIR to a new folder for this demo."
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

finish_local_demo() {
    local dir port address setup
    dir=$(desktop_dir)
    install -d -m 0700 "$dir"
    write_fleet_universe
    if [ ! -f "$state/local-demo-port" ]; then
        python3 - "$state/local-demo-port" <<'PY'
import socket
import sys

while True:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        if 20000 <= port <= 59999:
            with open(sys.argv[1], "x") as saved:
                saved.write(f"{port}\n")
            break
PY
    fi
    port=$(cat "$state/local-demo-port")
    setup=$payload_dir/subspace-installer/vm/local-demo-network.sh
    say "Setting up loopback Headscale and seeding the paired demo workspace."
    vm sudo -n bash "$setup" install "$port"
    fetch_private "$state/control.crt" sudo -n cat /etc/subspace-local-network/control.crt
    fetch_private "$state/ca.crt" sudo -n cat /root/fleet/fleet.secrets/local-demo-ca.crt
    rm -f "$state/api.crt" "$state/irc.crt"
    address=$(vm sudo -n bash "$setup" address "$port")
    local_demo_forward
    if [ ! -f "$dir/embedded-network.json" ] || [ -f "$dir/embedded-network.key" ]; then
        fetch_private "$dir/embedded-network.key" sudo -n bash "$setup" desktop-key "$port"
    fi
    if [ ! -f "$dir/embedded-network.json" ] || [ -f "$dir/owner-invite" ]; then
        fetch_private "$dir/owner-invite" sudo -n bash "$setup" owner-invite "$port"
    fi
    printf '%s\n' "$dir" > "$state/local-demo-profile"
    python3 - "$dir" "$state" "$port" "$address" <<'PY'
import ipaddress
import json
import sys
from pathlib import Path
from tempfile import NamedTemporaryFile

profile, state, port, raw_address = sys.argv[1:]
profile, state = Path(profile), Path(state)
address = str(ipaddress.IPv4Address(raw_address))

def write(name, payload):
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=profile, delete=False) as output:
        json.dump(payload, output, indent=2)
        output.write("\n")
    Path(output.name).replace(profile / name)

ca_pem = (state / "ca.crt").read_text(encoding="utf-8")
write("embedded-network.json", {
    "control_url": f"https://127.0.0.1:{port}",
    "control_ca_pem": (state / "control.crt").read_text(encoding="utf-8"),
    "api_ca_pem": ca_pem,
    "irc_ca_pem": ca_pem,
    "api_address": address,
    "irc_host": "127.0.0.1",
    "irc_port": 6697,
    "irc_address": address,
    "owner_invite_file": "owner-invite",
})
write("connection.json", {"api_url": "https://api.subspace.test", "identity_provider": "pairing"})
PY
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
        load_target
        if [ -f "$state/local-demo-port" ]; then
            [ -f "$state/local-demo-profile" ] ||
                die "This demo needs its Desktop profile. Rerun the installer with --local-demo."
            local_demo_forward
            note "Paired Desktop profile: $(cat "$state/local-demo-profile")"
            exit 0
        fi
        if [ -n "$agentsview_url" ]; then read_summary; write_agentsview; fi
        if grep -q '^SUBSPACE_STARGATE_API=1' "$state/summary.env" 2>/dev/null && vm true 2>/dev/null; then
            fetch_private "$state/stargate-api.token" sudo -n subspace-setup stargate-token || true
        fi
        IRC_TARGET=$irc_target write_desktop_config ;;
    ssh) load_target; ssh_opts; do_ssh ${passthrough[@]+"${passthrough[@]}"} ;;
    audit) load_target; vm sudo -n subspace-setup audit ;;
    status)
        load_target
        cat "$state/target.env"
        [ "$KIND" = lima ] && limactl list "$VM"
        vm sudo -n subspace-setup status ;;
    stop|start)
        load_target
        [ "$KIND" = lima ] || die "Only local VMs can be stopped or started here."
        limactl "$command" "$VM"
        if [ "$command" = start ] && [ -f "$state/local-demo-port" ]; then local_demo_forward; fi ;;
    destroy)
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
