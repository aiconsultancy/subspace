# Pilot Suco reads on an enrolled OpenCode fleet

Leave `sucoReads` out of fleet.json to keep the current setup. With
`api.enrolment` and `sucoReads` both true, OpenCode keeps native MCP and
gets a separate local server. Legacy listeners and Claude SDK officers do
not use it. It adds no writes. Test each proposed write separately before
changing that boundary.

Set `sucoReads` to `"briefings"` for the five reads plus
`suco_prepare-issue-work` and `suco_prepare-fleet-briefing`. This requires
a separate bundle. The longer calls have a two-minute MCP timeout.
GitHub checks and delivery readiness stay on the operator machine because
the signed proxy only serves Subspace.

Set `sucoReads` to `"workflows"` for eleven reads. This adds
`prepare-feature-work`, `check-project-health`, `prepare-standup` and
`plan-initiative` to the seven briefing tools. These calls use the signed
officer proxy and a three-minute timeout. Treat plans with gaps as provisional.
Review packets need GitHub access. Keep those, issue completion and fleet
coordination on the operator machine. No officer receives a write grant.

## Prepare once per revision

On a build machine with Git, Python 3.12 and Bun 1.5.0, use a checkout of
each repository containing the commits in [the pins](../lib/suco.py). Start in
`subspace-installer`. Use a fresh directory for the output.

```sh
out=$(mktemp -d)
bash suco/build.sh /path/to/suco "$out"
```

The build reads committed sources, installs Suco's frozen dependencies
without lifecycle scripts, and bundles its catalogue and MCP tools with a fixed list of
static imports. The fleet client replaces the personal account module before
bundling. There is no discovery, sign-in helper, token fallback or tool for
installing more abilities. The build checks the result against the installer's
SHA-256 and both Git revisions. Keep the two output files together.

Run the local pilot with the frozen dependencies installed in `../abilities`,
`../subspace-api` and a compatible Stargate checkout (tested at
`8bda1e573a66a24c05999529b6a25cfe904d9c2f`).

```sh
TMPDIR=/tmp bun suco/pilot.mjs "$out/fleet.mjs" /path/to/stargate
```

For seven or eleven tools, append `briefings` or `workflows` respectively to both
commands and use a separate output directory. The pilot signs requests and uses an officer account in the
SQLite fixture to check fleet access and assigned work.

It uses a temporary SQLite API, Stargate's test enrolment and real signing
proxy. It simulates the captain's Linux username and verifies each GET
against the captain's certificate. After verification the proxy fixture uses
a test account for SQLite, so this does not establish live API permissions. It checks the MCP inventory, rejects a
write call and stops the proxy to check failure handling.

## Stage and enable

Transfer the two files to a private directory on the test VM. Set `out`
to that directory on the VM and set `target` to the absolute directory printed
by the build. As an administrator, stage the files before
applying the fleet configuration.

```sh
: "${target:?Use the staging directory printed by the build}"
sudo install -d -o root -g root -m 0755 "$target"
sudo install -o root -g root -m 0644 "$out/fleet.mjs" "$out/revisions" "$target/"
```

Set `sucoReads` to `true`, `"briefings"` or `"workflows"` in fleet.json and reapply. The installer checks
ownership, modes, revisions and digest. Its permission grants precede
operator rules. Check the effective permissions and connected tools on the
test officer before giving it work. Expect these actions and, in briefing mode, the two additional reads above.

- `suco_find-subspace-issues`
- `suco_read-subspace-issue`
- `suco_find-subspace-projects`
- `suco_find-subspace-decisions`
- `suco_read-subspace-decision`

Check that a matching operator deny still wins. Verify the captain's
audit identity on a read. Stargate's curated crew sessions deny Suco tools.
Keep that denial in place. If crew use the existing signed REST command,
verify that it records their captain's identity. The existing
`subspace-request` command selects the socket from the Linux user. If it is
unavailable, fix the proxy. Do not supply a token.

## Upgrade, restore or disable

To revert from eleven reads to seven, keep the previous bundle staged,
restore `"sucoReads": "briefings"` and reapply. Confirm the seven tools and
the native server before releasing work.

Keep the directory named for the digest and both revisions with the matching installer backup. Stage each new
reviewed bundle in its own directory before upgrading. Reapplying reuses
that directory. For offline restore, restore the matching directory with
its original ownership and modes before running the installer. Missing or
changed files stop validation. To disable, remove `sucoReads` and reapply.
Confirm Suco is absent and native MCP still works. Retain the old files for
rollback until the corresponding backup expires.
