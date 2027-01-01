#!/usr/bin/env bash
# Exercise desktop-session.sh with a fake launchctl that runs the agent's
# program as launchd would: only the plist's environment, output to its log.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
fixture="$(cd "$(mktemp -d "${TMPDIR:-/tmp}/subspace-desktop-session-test.XXXXXX")" && pwd -P)"
mkdir -p "$fixture/bin" "$fixture/plists" "$fixture/work" "$fixture/tmp"
# Stay well inside test-scripts.sh's two-second outer termination grace.
wait_jobs_gone() {
	local pid waited=0 alive
	while (( waited < 5 )); do
		alive=0
		for pid in "$@"; do
			if kill -0 "$pid" 2>/dev/null || kill -0 -- "-$pid" 2>/dev/null; then
				alive=1
				break
			fi
		done
		(( alive == 0 )) && return 0
		sleep 0.1
		waited=$((waited + 1))
	done
	return 1
}
stop_jobs() {
	local job pid pgid owner program pids=""
	for job in "$fixture"/job-*; do
		[[ -f "$job" ]] || continue
		{
			IFS= read -r pid || true
			IFS= read -r program || true
		} <"$job"
		case "$pid" in '' | *[!0-9]*) continue ;; esac
		[[ -n "${program:-}" ]] || continue
		owner="$(ps -ww -p "$pid" -o command= 2>/dev/null || true)"
		[[ "$owner" == *"$program"* ]] || continue
		pgid="$(ps -p "$pid" -o pgid= 2>/dev/null | tr -d ' ' || true)"
		if [[ "$pgid" = "$pid" ]]; then
			kill -TERM -- "-$pid" 2>/dev/null || true
		else
			kill -TERM "$pid" 2>/dev/null || true
		fi
		pids="$pids $pid"
	done
	# shellcheck disable=SC2086 # PIDs are decimal words.
	if wait_jobs_gone $pids; then
		return 0
	fi
	for pid in $pids; do
		kill -KILL "$pid" 2>/dev/null || true
		kill -KILL -- "-$pid" 2>/dev/null || true
	done
	# shellcheck disable=SC2086
	wait_jobs_gone $pids || true
}
caller=""
# shellcheck disable=SC2329 # Called by the EXIT trap.
cleanup() {
	stop_jobs
	# A helper that is still stopping logs its bootout in the folder, and rm
	# fails when that comes while it empties the folder. The helper ends by
	# itself once its job is gone.
	[[ -z "$caller" ]] || wait "$caller" 2>/dev/null || true
	rm -rf "${fixture:?}"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
cat >"$fixture/bin/launchctl" <<'PY'
#!/usr/bin/env python3
import os, plistlib, shutil, signal, subprocess, sys
fixture = os.environ["FIXTURE"]
with open(f"{fixture}/launchctl.log", "a") as log:
    log.write(" ".join(sys.argv[1:]) + "\n")
command = sys.argv[1]
if command == "managername":
    print(os.environ.get("FAKE_LAUNCHD_MANAGER", "Background"))
elif command == "bootstrap":
    assert sys.argv[2] == f"gui/{os.getuid()}", sys.argv[2]
    shutil.copy(sys.argv[3], f"{fixture}/plists/")
    with open(sys.argv[3], "rb") as file:
        job = plistlib.load(file)
    assert job["RunAtLoad"] is True
    output = open(job["StandardOutPath"], "ab")
    launcher = (
        "import os, sys\n"
        "job, program = sys.argv[1], sys.argv[2]\n"
        "with open(job, 'w') as file:\n"
        "    file.write(f'{os.getpid()}\\n{program}\\n')\n"
        "os.setsid()\n"
        "os.execv(sys.argv[3], sys.argv[3:])\n"
    )
    subprocess.Popen(
        [sys.executable, "-c", launcher, f"{fixture}/job-{job['Label']}",
         job["ProgramArguments"][1], *job["ProgramArguments"]],
        env=job["EnvironmentVariables"], cwd="/", stdin=subprocess.DEVNULL,
        stdout=output, stderr=output)
elif command == "bootout":
    label = sys.argv[2].rsplit("/", 1)[1]
    try:
        with open(f"{fixture}/job-{label}") as file:
            pid = int(file.readline())
        try:
            os.killpg(pid, signal.SIGTERM)
        except ProcessLookupError:
            os.kill(pid, signal.SIGTERM)
    except (FileNotFoundError, ProcessLookupError):
        pass
else:
    sys.exit(f"unexpected launchctl call: {sys.argv[1:]}")
PY
chmod 755 "$fixture/bin/launchctl"
export FIXTURE="$fixture" PATH="$fixture/bin:$PATH" TMPDIR="$fixture/tmp/" DESKTOP_SESSION_POLL=0.05
helper="$root/scripts/desktop-session.sh"

# Output streams back, the folder and the allowed variables cross, the
# command's status comes back, and no credential reaches the plist.
cd "$fixture/work"
status=0
SIGNING_IDENTITY='Developer ID Application: Fixture (TEAMID)' RELEASE_DRAFT=1 MISE_ENV=terminal \
	SUBSPACE_GITHUB_OAUTH_CLIENT_SECRET=fixture-oauth-secret MISE_GITHUB_TOKEN=fixture-token \
	UNRELATED=fixture-unrelated \
	bash "$helper" bash -c 'pwd; echo "identity=$SIGNING_IDENTITY draft=$RELEASE_DRAFT env=$MISE_ENV"
		echo "secret=${SUBSPACE_GITHUB_OAUTH_CLIENT_SECRET:-unset} token=${MISE_GITHUB_TOKEN:-unset}"
		echo "unrelated=${UNRELATED:-unset} home=$HOME"; echo to-stderr >&2; exit 7' "argument with spaces" \
	>"$fixture/out" 2>"$fixture/err" || status=$?
test "$status" = 7
grep -Fxq "$fixture/work" "$fixture/out"
grep -Fxq 'identity=Developer ID Application: Fixture (TEAMID) draft=1 env=terminal' "$fixture/out"
grep -Fxq 'secret=unset token=unset' "$fixture/out"
grep -Fxq "unrelated=unset home=$HOME" "$fixture/out"
grep -Fxq 'to-stderr' "$fixture/out"
if grep -rFq -e fixture-oauth-secret -e fixture-token "$fixture/plists"; then
	echo 'a credential reached the plist' >&2
	exit 1
fi
grep -q '^bootout gui/[0-9]*/com.subspace.desktop-session\.' "$fixture/launchctl.log"
test -z "$(ls -A "$fixture/tmp")"

# Arguments cross unchanged, and every run has its own label.
# shellcheck disable=SC2016 # A literal $HOME must arrive unexpanded.
arguments=("argument with spaces" '$HOME' '<&>')
bash "$helper" printf '[%s]\n' "${arguments[@]}" >"$fixture/out"
test "$(cat "$fixture/out")" = "$(printf '[%s]\n' "${arguments[@]}")"
test "$(grep -c '^bootstrap ' "$fixture/launchctl.log")" = 2
test "$(find "$fixture/plists" -name '*.plist' | wc -l | tr -d ' ')" = 2

# An interrupt stops the command and removes the agent and its files.
bash "$helper" bash -c 'echo started; sleep 30; echo finished' >"$fixture/out" 2>&1 &
caller=$!
# Wait for the command to start, however long a busy machine takes.
for _ in $(seq 600); do grep -q started "$fixture/out" 2>/dev/null && break; sleep 0.05; done
grep -q started "$fixture/out"
kill -TERM "$caller"
status=0
wait "$caller" || status=$?
test "$status" = 143
if grep -q finished "$fixture/out"; then echo 'the interrupted command kept running' >&2; exit 1; fi
test "$(grep -c '^bootout ' "$fixture/launchctl.log")" = 3
test -z "$(ls -A "$fixture/tmp")"

# Only macOS has a desktop session.
mkdir "$fixture/linux"
printf '#!/usr/bin/env bash\necho Linux\n' >"$fixture/linux/uname"
chmod 755 "$fixture/linux/uname"
if PATH="$fixture/linux:$PATH" bash "$helper" true 2>"$fixture/err"; then
	echo 'the helper must refuse outside macOS' >&2
	exit 1
fi
grep -Fq 'runs only on macOS' "$fixture/err"
echo "desktop-session fixtures passed"
