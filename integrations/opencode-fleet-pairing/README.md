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
- **From the OpenCode CLI** — Run
  `opencode plugin add @aiconsultancy/subspace-fleet@latest` for automatic
  updates. Use `opencode plugin update @aiconsultancy/subspace-fleet` to
  check for an update now. The unqualified package name installs the current
  release without requesting automatic updates. If Subspace installed the
  plugin first, quit OpenCode and move `plugins/subspace-fleet-opencode-pairing/`
  outside your OpenCode configuration directory before using `plugin add`.

Restart OpenCode Desktop after installing or updating the plugin. If the npm
plugin at 0.17.0 reports that the pairing extension is unavailable, update it
and restart before copying a fresh pairing link.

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
run the launcher from a trusted directory. Use the same package as the GUI.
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
npx @aiconsultancy/subspace-fleet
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
the pairing through the API. For repeatable launches, pin a published version
with `npx @aiconsultancy/subspace-fleet@X.Y.Z`.

## Build and test locally

Run these commands in this directory with Bun 1.4.4 and Node.js.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run typecheck
bun test
npm pack
bun run check:package
```

For a local Desktop 2.5.1 build, copy `package.json` and
`dist/gui-experimental.cjs` into `plugins/subspace-fleet-opencode-pairing/`
under the OpenCode configuration directory, keeping the `dist` subdirectory.
For Desktop 2.3.2, add the absolute path of this built directory to the
`plugin` array in the OpenCode user configuration and restart Desktop.
