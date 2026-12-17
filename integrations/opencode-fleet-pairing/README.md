# Connect OpenCode to a Subspace fleet

Use a paired Subspace workstation with the fleet's OpenCode pairing grant and
access to the [private gateway](https://github.com/aiconsultancy/subspace/blob/main/docs/headscale.md#pair-opencode-desktop-with-a-fleet).
Each link works once for up to five minutes. Copy a separate link for each client.
Treat it as a password.

## Set up OpenCode Desktop

Use OpenCode Desktop 2.5.1. Choose one installation method per profile.

- **From Subspace on macOS** — In the OpenCode Space, select the fleet and
  open **Pair OpenCode Desktop…**. Choose **Install OpenCode plugin** or
  **Update OpenCode plugin** if offered. Restart OpenCode Desktop. This
  copies the bundled extension into the current user's OpenCode plugins folder
  without changing the OpenCode configuration. It leaves newer versions,
  modified copies and separately configured plugins alone.
- **From npm** — For a new profile, run
  `opencode plugin add @aiconsultancy/subspace-fleet@0.18.0` for the
  [verified release](https://www.npmjs.com/package/@aiconsultancy/subspace-fleet/v/0.18.0).
  Use `@latest` instead of `@0.18.0` to follow future releases. Before a
  controlled upgrade, check `npm view @aiconsultancy/subspace-fleet name version`
  and replace the existing version in the registration. Adding a pin over
  `@latest` can leave both active.

Quit and reopen OpenCode Desktop after installing or updating. Use
`opencode debug paths` to check the configuration and cache folders.
If OpenCode Desktop and the terminal use different profiles, apply changes
to the Desktop profile. Subspace cannot inspect another app's environment.

### Recover a stale installation

If npm 0.17.0 reports that the pairing extension is unavailable, quit
OpenCode Desktop. Reopen **Pair OpenCode Desktop…** in Subspace on macOS
and choose **Update OpenCode plugin** if offered. The menu checks the local
profile each time it opens.

For a single `@aiconsultancy/subspace-fleet@latest` entry in `opencode.json`,
Subspace recognises the original 0.17.0 GUI by its SHA-256 digest. It moves
only that package cache to a private `.subspace-npm-*` backup in OpenCode's
cache directory. Restart OpenCode online to resolve the plugin again.
If necessary, repeat `opencode plugin add @aiconsultancy/subspace-fleet@latest`
in that profile. Subspace never runs npm or edits your registration.

For pinned, duplicated, modified or custom installations, check the profile
manually. Keep one registration. When switching from the bundle to npm,
move `plugins/subspace-fleet-opencode-pairing/` outside your configuration
directory first. A bundled update keeps the old folder under
`.subspace-plugin-*` in that directory. Reopen sessions from the new
server list after switching, as old tabs can still point to the earlier plugin.

In OpenCode Desktop, select the local server and check **Settings → Extensions
→ Plugins**. For a custom configuration directory, check `opencode debug paths`
and use the CLI installation method. If you have an older development install,
keep your local changes and remove the old registration before switching methods.
You may need to pair again after switching.

## Pair OpenCode Desktop

1. In Subspace, choose **OpenCode → Pair OpenCode Desktop… → Copy link**
   for the selected fleet. You can copy a link without installing locally.
2. In OpenCode Desktop, open **Add server → Pair a Subspace fleet…** or use
   the command palette. Paste the link and check the API origin before confirming.
3. Under **Servers**, select a ship and open an existing session. Each ship's
   server includes its crew sessions.

The extension seals the passwords with the operating system credential store.
Linux needs a supported system keyring. **Remove** on one ship removes all the
servers from that pairing locally. The issuing operator can revoke it in the API.

## Connect from a terminal

On macOS or Linux, install the OpenCode v2 CLI and Node.js 22.14 or newer. Then
run the launcher from a trusted directory. No Desktop plugin is required.
OpenCode's plugin installer only registers the GUI and does not add the
launcher to your shell's PATH.

The launcher checks for OpenCode before asking for a link. It uses the same
absolute executable for the version check and the session. Put OpenCode on
your PATH in a standard system, Homebrew or MacPorts bin directory, or in
`~/.opencode/bin`, `~/.local/bin`, `~/.bun/bin` or `~/bin`. Only these
directories reach the child process. The executable must resolve inside
one of them or the OpenCode package directory of a supported Homebrew
or system npm installation. For a custom installation, install the trusted
binary directly into `~/.local/bin`.

```sh
npx @aiconsultancy/subspace-fleet@0.18.0
```

Wait for the hidden prompt, paste a fresh fleet link and press Enter.
Only answer **y** after reading the API address. Choose a number when the
ship list appears. If a question disappears on version 0.18.0, cancel with
Ctrl+C and upgrade the launcher before pairing. The launcher starts `opencode --server` for that
ship. To resume a known session, add `--session <id>`. To install the launcher
on your PATH, use `npm install --global @aiconsultancy/subspace-fleet` and
run `subspace-fleet`.

The launcher passes only the selected ship's password to OpenCode through
`OPENCODE_PASSWORD`. It does not save credentials or read Desktop's keyring.
Use a fresh link each time. Exiting the CLI does not revoke the server-side
pairing. Each redemption issues credentials for **all** ships, valid for up to
30 days, even if you cancel at ship selection. The issuing operator can revoke
the pairing from the paired device using
`DELETE /api/v1/fleets/{fleetId}/opencode-pairings/{pairingId}`.

Decline at the API prompt to leave the link unused. After confirmation,
press Enter without a ship number or Ctrl+C to exit. Builds with the
revocation prompt show the fleet and pairing IDs above the ship list.
Keep these references for revocation. Never share the link or passwords.
The 0.18.0 launcher predates this prompt. Selecting a ship before issuance
would need a separate roster request and a single-ship API grant. The
current redemption endpoint returns the whole fleet in one response.

## Build and test locally

Run these commands in this directory with Bun 1.4.4 and Node.js. The macOS
app bundling script and package check also need `jq` (`brew install jq`).

```sh
bun install --frozen-lockfile --ignore-scripts
bun run typecheck
bun run test
npm pack
bun run check:package
```

For a local Desktop 2.5.1 build, copy `package.json` and
`dist/gui-experimental.cjs` into `plugins/subspace-fleet-opencode-pairing/`
under the OpenCode configuration directory, keeping the `dist` subdirectory.
For Desktop 2.3.2, add the absolute path of this built directory to the
`plugin` array in the OpenCode user configuration and restart Desktop.
