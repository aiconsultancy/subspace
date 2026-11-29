#!/usr/bin/env bash
# Run on a single local Lima guest, after the fleet has been installed.
set -euo pipefail
umask 077

case ${1:-} in
    install|desktop-key|owner-invite|address) action=$1 ;;
    *) exit 2 ;;
esac
port=${2:-}
[[ $EUID == 0 && $port =~ ^[0-9]{5}$ && $port -ge 20000 && $port -le 59999 ]] || exit 2

dir=/etc/subspace-local-network
state=/var/lib/subspace-local-network
binary=/opt/subspace-local-network
socket=/run/subspace-local-network/tailscaled.sock
control_url=https://127.0.0.1:$port
compose=(docker compose --project-name subspace-api --project-directory /opt/subspace/api
    --env-file /root/fleet/api.env -f /opt/subspace/api/compose.yaml -f /root/fleet/api.override.yaml)
headscale() { "$binary/headscale" --config "$dir/headscale.yaml" "$@"; }
tailscale() { "$binary/tailscale" --socket "$socket" "$@"; }
owner_invite() {
    local organisation admin_email
    organisation=$(jq -er '.organisation' /root/fleet/answers.json)
    admin_email=$(jq -er '.adminEmail' /root/fleet/answers.json)
    "${compose[@]}" exec -u 0 -T api bun run --silent auth:owner "$organisation" \
        --name 'Local demo owner' --email "$admin_email" | grep -E '^spair1\.[a-zA-Z0-9_-]{64}$'
}

case $action in
    desktop-key)
        workstation=$(headscale users list --output json | jq -er '.[] | select(.name == "workstation") | .id')
        headscale preauthkeys create --user "$workstation" --expiration 1h
        exit ;;
    owner-invite)
        owner_invite
        exit ;;
    address)
        tailscale ip -4
        exit ;;
esac

[[ -f /root/fleet/summary.env && -f /root/fleet/irc-tls/cert.pem ]] ||
    { echo "The local demo requires an installed fleet with its own API and TLS IRC." >&2; exit 1; }
caddy=/opt/subspace-fleet/bin/caddy
packages=(curl jq openssl)
if [[ ! -x $caddy ]]; then
    caddy=/usr/bin/caddy
    # If previews were left out, install Caddy without starting its distro
    # welcome page on all interfaces.
    if [[ ! -x $caddy ]]; then
        systemctl mask caddy.service
        packages+=(caddy)
    fi
fi
apt-get -o DPkg::Lock::Timeout=300 install -y --no-install-recommends "${packages[@]}"
getent passwd subspace-local-network >/dev/null ||
    useradd --system --user-group --home-dir "$state" --shell /usr/sbin/nologin subspace-local-network
getent passwd subspace-local-gateway >/dev/null ||
    { echo "The local demo gateway account has not been configured by the fleet installer." >&2; exit 1; }
install -d -m 0755 -g subspace-local-network "$dir"
install -d -m 0700 -o subspace-local-network -g subspace-local-network "$state"
install -d -m 0755 "$binary"
staging=$(mktemp -d)
trap 'rm -r -- "$staging"' EXIT

if [[ -f $dir/port ]]; then
    [[ $(cat "$dir/port") == "$port" ]] || { echo "The local demo coordinator port changed." >&2; exit 1; }
else
    printf '%s\n' "$port" >"$dir/port"
fi

case $(dpkg --print-architecture) in
    amd64) arch=amd64; headscale_sha=4f55dc066924bdc234a4b300c7330df4fbd89d42ba180176b6335d4a3c19759b
        tailscale_sha=e56693ff74a64f2591b7e819c280635a100aae1ddfb0ef058fcd052b7cd8d16c ;;
    arm64) arch=arm64; headscale_sha=0b02e6f23e0fc3cbe679f9fd3abf9933f6c579e1cb7fca94e2d921d15948b755
        tailscale_sha=d6bed2720310b328b861f943d7b4016c5358a9bad60575eb51e8143b79068484 ;;
    *) exit 2 ;;
esac
headscale_version=0.29.8
tailscale_version=1.104.7
version_stamp=$headscale_version/$tailscale_version
if [[ $(cat "$binary/versions" 2>/dev/null || true) != "$version_stamp" ]]; then
    download() {
        curl --fail --silent --show-error --location --retry 3 --max-time 300 "$1" -o "$2"
        printf '%s  %s\n' "$3" "$2" | sha256sum --check --status
    }
    download "https://github.com/juanfont/headscale/releases/download/v$headscale_version/headscale_${headscale_version}_linux_$arch" \
        "$staging/headscale" "$headscale_sha"
    asset=tailscale_${tailscale_version}_$arch
    download "https://pkgs.tailscale.com/stable/$asset.tgz" "$staging/tailscale.tgz" "$tailscale_sha"
    tar -xzf "$staging/tailscale.tgz" -C "$staging" "$asset/tailscale" "$asset/tailscaled"
    install -m 0755 "$staging/headscale" "$staging/$asset/tailscale" "$staging/$asset/tailscaled" "$binary/"
    printf '%s\n' "$version_stamp" >"$binary/versions"
fi

certificate() {
    local name=$1 san=$2 group=$3
    if [[ -f $dir/$name.crt && -f $dir/$name.key ]]; then
        return
    fi
    openssl req -new -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc -days 3650 \
        -subj "/CN=Subspace local demo $name" -addext "subjectAltName=$san" \
        -addext "basicConstraints=critical,CA:FALSE" \
        -keyout "$staging/$name.key" -out "$staging/$name.crt"
    install -m 0640 -g "$group" "$staging/$name.key" "$staging/$name.crt" "$dir/"
}

certificate control IP:127.0.0.1 subspace-local-network
certificate api DNS:api.subspace.test subspace-local-gateway
fingerprint=$(openssl x509 -in "$dir/control.crt" -outform der | sha256sum)
fingerprint=${fingerprint%% *}
install -m 0640 -g subspace-local-network /dev/stdin "$dir/derp.yaml" <<MAP
regions:
  999:
    regionid: 999
    regioncode: local
    regionname: Subspace Local
    nodes:
      - name: 'local'
        regionid: 999
        hostname: '127.0.0.1'
        ipv4: '127.0.0.1'
        ipv6: 'none'
        derpport: $port
        stunport: -1
        certname: 'sha256-raw:$fingerprint'
MAP
install -m 0640 -g subspace-local-network /dev/stdin "$dir/policy.hujson" <<'POLICY'
{
    "tagOwners": {"tag:demo-fleet": []},
    "grants": [{"src": ["workstation@"], "dst": ["tag:demo-fleet"], "ip": ["tcp:443", "tcp:6697"]}],
    "nodeAttrs": [{"target": ["*"], "attr": ["disable-captive-portal-detection", "debug-disable-upnp"]}]
}
POLICY
install -m 0640 -g subspace-local-network /dev/stdin "$dir/headscale.yaml" <<CONFIG
server_url: $control_url
listen_addr: 127.0.0.1:$port
metrics_listen_addr: ""
grpc_listen_addr: 127.0.0.1:50443
tls_cert_path: $dir/control.crt
tls_key_path: $dir/control.key
noise:
  private_key_path: $state/noise.key
prefixes:
  v4: 100.64.0.0/10
  v6: fd7a:115c:a1e0::/48
  allocation: sequential
derp:
  server:
    enabled: true
    region_id: 999
    region_code: local
    region_name: Subspace Local
    verify_clients: true
    stun_listen_addr: "127.0.0.1:13478"
    private_key_path: $state/derp.key
    automatically_add_embedded_derp_region: false
  urls: []
  paths: [$dir/derp.yaml]
  auto_update_enabled: false
disable_check_updates: true
database:
  type: sqlite
  sqlite:
    path: $state/state.sqlite
    write_ahead_log: true
policy:
  mode: file
  path: $dir/policy.hujson
dns:
  magic_dns: false
  base_domain: ""
  override_local_dns: false
unix_socket: $state/headscale.sock
unix_socket_permission: "0600"
logtail:
  enabled: false
taildrop:
  enabled: false
CONFIG

install -m 0644 /dev/stdin /etc/systemd/system/subspace-local-headscale.service <<UNIT
[Unit]
Description=Subspace local demo Headscale coordinator
After=network-online.target

[Service]
User=subspace-local-network
Group=subspace-local-network
ExecStart=$binary/headscale --config $dir/headscale.yaml serve
Restart=on-failure
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths=$state

[Install]
WantedBy=multi-user.target
UNIT
install -m 0644 /dev/stdin /etc/systemd/system/subspace-local-overlay.service <<UNIT
[Unit]
Description=Subspace local demo overlay endpoint
After=subspace-local-headscale.service
Wants=subspace-local-headscale.service

[Service]
User=subspace-local-network
Group=subspace-local-network
RuntimeDirectory=subspace-local-network
StateDirectory=subspace-local-overlay
StateDirectoryMode=0700
Environment=SSL_CERT_FILE=$dir/control.crt TS_NO_LOGS_NO_SUPPORT=true TS_FORCE_NOISE_443=true TS_DISABLE_PORTMAPPER=1
ExecStart=$binary/tailscaled --tun=userspace-networking --statedir=/var/lib/subspace-local-overlay --socket=$socket --port=0 --no-logs-no-support
Restart=on-failure
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict

[Install]
WantedBy=multi-user.target
UNIT

# This VM has no public inbound listener. The API's development endpoint is
# needed by the local fleet installer, and only the guest may call it.
install -m 0644 /dev/stdin "$dir/Caddyfile" <<CONFIG
{
    auto_https off
    admin off
}
https://api.subspace.test:18444 {
    bind 127.0.0.1
    tls $dir/api.crt $dir/api.key
    @dev path /api/v1/auth/dev /api/v1/auth/dev/*
    respond @dev 404
    reverse_proxy http://127.0.0.1:3000
}
CONFIG
install -m 0644 /dev/stdin /etc/systemd/system/subspace-local-gateway.service <<UNIT
[Unit]
Description=Subspace local demo HTTPS gateway
After=network-online.target

[Service]
User=subspace-local-gateway
Group=subspace-local-gateway
StateDirectory=subspace-local-gateway
StateDirectoryMode=0700
Environment=XDG_DATA_HOME=/var/lib/subspace-local-gateway XDG_CONFIG_HOME=/var/lib/subspace-local-gateway
ExecStart=$caddy run --config $dir/Caddyfile --adapter caddyfile
Restart=on-failure
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
services=(subspace-local-headscale.service subspace-local-overlay.service subspace-local-gateway.service)
systemctl enable "${services[@]}"
systemctl restart "${services[@]}"
for (( attempt=1; attempt<=30; attempt++ )); do
    curl --noproxy '*' --silent --fail --cacert "$dir/control.crt" "$control_url/health" >/dev/null && break
    sleep 1
done
curl --noproxy '*' --fail --silent --show-error --cacert "$dir/control.crt" "$control_url/health" >/dev/null
curl --noproxy '*' --fail --silent --show-error --cacert "$dir/api.crt" \
    --resolve api.subspace.test:18444:127.0.0.1 https://api.subspace.test:18444/health >/dev/null

headscale users list --output json | jq -e 'any((. // [])[]; .name == "workstation")' >/dev/null ||
    headscale users create workstation >/dev/null
if ! tailscale ip -4 >/dev/null 2>&1; then
    headscale preauthkeys create --tags tag:demo-fleet --expiration 10m >"$staging/overlay-key"
    tailscale up --login-server "$control_url" --auth-key "file:$staging/overlay-key" \
        --hostname subspace-demo-fleet --accept-dns=false --timeout 45s
fi
tailscale serve --bg --tcp=443 tcp://127.0.0.1:18444 >/dev/null
tailscale serve --bg --tcp=6697 tcp://127.0.0.1:6697 >/dev/null

if [[ ! -f $dir/seeded ]]; then
    owner_invite | "${compose[@]}" exec -T -e SEED_IRC_HOST=127.0.0.1 -e SEED_IRC_TLS_PORT=6697 \
        api bun run --silent seed:demo --paired-owner-stdin
    touch "$dir/seeded"
fi
