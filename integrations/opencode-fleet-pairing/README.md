# Pair OpenCode Desktop with a Subspace fleet

The extension adds **Pair a Subspace fleet…** to OpenCode Desktop's **Add
server** menu and command palette. One link adds every eligible officer as a
named server. The link can be used once and expires within five minutes.

## Install for development

Use OpenCode Desktop 2.3.2 and Bun.

```sh
bun install --frozen-lockfile
bun run build
```

In the OpenCode user configuration, add this directory's absolute path to the
`plugin` array. Use the directory containing this README and `package.json`.
Restart OpenCode Desktop to load the extension from the local OpenCode server.

```json
{
  "plugin": ["/path/to/subspace/integrations/opencode-fleet-pairing"]
}
```

In Subspace, open **OpenCode**, choose **Pair OpenCode Desktop…** and copy the fleet's link.
Paste it into **Pair a Subspace fleet…** in OpenCode Desktop. Confirm the
Subspace API origin shown in the dialog. One pairing adds each ship under
**Servers**. Select a ship to see the officer and crew sessions on its own
private OpenCode server.

The extension redeems the code in the desktop main process and seals the
returned per-officer passwords using the operating system credential store.
Linux needs a supported system keyring. The user can remove all local server
entries for a fleet using **Remove** on one of its officers. The issuing
operator can revoke that pairing through the API.

See the [fleet gateway setup](../../docs/headscale.md#pair-opencode-desktop-with-a-fleet).
