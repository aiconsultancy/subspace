#!/usr/bin/env bash
# Run the shipping Ergo auth hook against the isolated Desktop capture API.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
fixture="${1:?fixture directory required}"
api="${2:?loopback API URL required}"
port="${3:?loopback IRC port required}"

mkdir -p "$fixture/irc/slots"
printf '%s\n' '{"version":1,"names":[]}' >"$fixture/irc/local-accounts.json"
if ! command -v flock >/dev/null 2>&1; then
    # macOS has flock(2) but no utility. The real hook uses only this
    # nonblocking acquire on its inherited descriptor.
    cat >"$fixture/bin/flock" <<'PYTHON'
#!/usr/bin/env python3
import fcntl
import sys

if sys.argv[1:] != ["-n", "8"]:
    sys.exit(2)
try:
    fcntl.flock(8, fcntl.LOCK_EX | fcntl.LOCK_NB)
except OSError:
    sys.exit(1)
PYTHON
    chmod 700 "$fixture/bin/flock"
fi

export PATH="$fixture/bin:$PATH"
export IRC_AUTH_API_URL="$api" IRC_AUTH_API_ALLOW_HTTP=true
export IRC_AUTH_API_TOKEN_FILE="$fixture/access-jwt"
export IRC_AUTH_LOCAL_LIST="$fixture/irc/local-accounts.json"
export IRC_AUTH_PASSPHRASE_PREFIX=sirc1.,sirc2.
export IRC_AUTH_SLOTS_DIR="$fixture/irc/slots" IRC_AUTH_API_CONCURRENCY=4
export IRC_TEST_RUN_DIR="$fixture/irc" IRC_TEST_LISTEN="127.0.0.1:$port"
install -m 700 "$root/../subspace-irc/subspace-auth.sh" "$fixture/irc/authenticate"
export IRC_TEST_AUTH_HOOK="$fixture/irc/authenticate"
unset IRC_TEST_CHANNELS
exec "$root/scripts/irc-test-server.sh"
