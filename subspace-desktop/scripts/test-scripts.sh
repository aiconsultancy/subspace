#!/usr/bin/env bash
# Run portable release and installer fixtures and the macOS-only bundle fixtures.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
platform="$(uname -s)"
case "$platform" in
MINGW* | MSYS* | CYGWIN* | Windows_NT) windows=1 ;;
*) windows=0 ;;
esac
if [[ "$windows" = 1 ]]; then
	# The release asset check runs only on the Ubuntu publish runner and needs
	# zip and unzip, which Git Bash on Windows runners does not have. The
	# pre-release fixtures start `bash` from native Windows Python, which
	# resolves to WSL there. Planning, publication and retention run on Ubuntu.
	# The version stamp also runs in the Windows build, where a failure stops
	# the run before anything is published.
	echo "release asset and pre-release fixtures skipped on $platform"
	# The offline Ghostty cache is off on Windows, so is its package step.
	echo "offline Ghostty cache fixtures skipped on $platform"
fi
if [[ "$platform" != Darwin ]]; then
	echo "macOS bundle fixtures skipped on $platform"
fi

logs="$(mktemp -d "${TMPDIR:-/tmp}/subspace-script-tests.XXXXXX")"
trap 'rm -rf "$logs"' EXIT
pids=()
names=()

run() {
	local name="$1"
	"$@" >"$logs/$name.log" 2>&1 &
	pids+=("$!")
	names+=("$name")
}

finish() {
	local status=0 index
	for index in "${!pids[@]}"; do
		if wait "${pids[$index]}"; then
			cat "$logs/${names[$index]}.log"
		else
			printf 'fixture failed: %s\n' "${names[$index]}" >&2
			cat "$logs/${names[$index]}.log"
			status=1
		fi
	done
	return "$status"
}

release_files() {
	# These fixtures change CARGO_HOME and run outside the workspace.
	# A global Cargo shim can lose its real binary in that environment.
	local cargo_bin cargo_dir=""
	if cargo_bin=$(rustup which cargo 2>/dev/null) && [[ -x "$cargo_bin" ]]; then
		cargo_dir="$(dirname "$cargo_bin")"
	fi
	PATH="${cargo_dir:+$cargo_dir:}$PATH" python3 -B "$root/scripts/test-release-files.py"
}

group_network() {
	python3 -I "$root/scripts/test-nett-api-test-server.py"
	python3 "$root/scripts/test-github-test-server.py"
	python3 -I "$root/scripts/test-sample-data.py"
	python3 "$root/scripts/test-package-web-space.py"
	python3 -I "$root/scripts/test-subspace-api-fixture-notifications.py"
	bash "$root/scripts/test-gallery-browser-session.sh"
	bash "$root/scripts/test-generate-icons.sh"
	bash "$root/scripts/test-product-icon-resources.sh"
	bash "$root/scripts/test-prepare-onnx-runtime.sh"
	bash "$root/scripts/test-release-signing-allowed.sh"
}

group_platform() {
	python3 -I "$root/scripts/test-subspace-api-test-server.py"
	python3 -I "$root/scripts/test-subspace-api-fixture-evidence.py"
	python3 -I "$root/scripts/test-fleet-api-test-server.py"
	if [[ "$windows" != 1 ]]; then
		release_files
	fi
	if [[ "$platform" = Darwin ]]; then
		bash "$root/scripts/test-bundle-mise.sh"
		bash "$root/scripts/test-desktop-session.sh"
		bash "$root/scripts/test-package-macos-ci.sh"
		python3 "$root/scripts/test-release-macos-worktree.py"
		bash "$root/scripts/test-run-app.sh"
		bash "$root/scripts/test-package-products.sh"
	fi
}

group_packaging() {
	if [[ "$windows" != 1 ]]; then
		bash "$root/scripts/test-check-licences.sh"
		bash "$root/scripts/test-release-assets.sh"
		bash "$root/scripts/test-prerelease-products.sh"
	fi
}

group_terminal() {
	if [[ "$windows" != 1 ]]; then
		bash "$root/scripts/test-prefetch-zig-deps.sh"
		bash "$root/scripts/test-ghostty-offline-env.sh"
		bash "$root/scripts/test-terminal-deps.sh"
		python3 "$root/scripts/test-prereleases.py"
	fi
	bash "$root/scripts/test-install-releases.sh"
	case "$platform" in
	Darwin | Linux) bash "$root/scripts/test-capture.sh" ;;
	esac
}

run group_network
run group_platform
run group_packaging
run group_terminal
finish
