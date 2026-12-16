# Pair OpenCode Desktop with a Subspace fleet

The extension adds **Pair a Subspace fleet…** to OpenCode Desktop's **Add
server** menu and command palette. One link adds every eligible officer as a
named server. The link can be used once and expires within five minutes.

## Build the extension

Run the following commands with Bun in this directory.

```sh
bun install --frozen-lockfile
bun run build
```

### OpenCode Desktop 2.5.1

In the OpenCode user configuration directory, create
`plugins/subspace-fleet-opencode-pairing/`. Copy `package.json` and
`dist/gui-experimental.cjs` into it, keeping the `dist` subdirectory.
The OpenCode CLI command `opencode debug paths` shows the configuration directory.
Check that the extension appears in **Settings > Extensions > Plugins**.
Restart OpenCode Desktop if the menu entry is missing.

### OpenCode Desktop 2.3.2

In the OpenCode user configuration, add this directory's absolute path to the
`plugin` array. Use the directory containing this README and `package.json`.
Restart OpenCode Desktop to load the extension from the local OpenCode server.

```json
{
  "plugin": ["/path/to/subspace/integrations/opencode-fleet-pairing"]
}
```

## Connect to a fleet

In Subspace, open **OpenCode**, choose **Pair OpenCode Desktop…** and copy the fleet's link.
Paste it into **Pair a Subspace fleet…** in OpenCode Desktop. Confirm the
Subspace API origin shown in the dialog. One pairing adds each ship under
**Servers**. Open an existing session on each server and confirm that its
messages load.

The extension redeems the code in the desktop main process and seals the
returned per-officer passwords using the operating system credential store.
Linux needs a supported system keyring. The user can remove all local server
entries for a fleet using **Remove** on one of its officers. The issuing
operator can revoke that pairing through the API.

See the [fleet gateway setup](../../docs/headscale.md#pair-opencode-desktop-with-a-fleet).
