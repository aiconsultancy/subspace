---
name: subspace-setup
description: Connect this agent to the person's Subspace API, in Claude Code or Codex (and optionally OpenCode or Claude Desktop) - check Node.js, ask for the Subspace address, sign in with device pairing, WorkOS, Microsoft Entra or development sign-in, and connect the subspace MCP server. Use when the subspace tools are missing, when the subspace server says Subspace is not set up on this computer, when sign-in fails, or when the person asks to set up, connect or repair Subspace.
---

# Set up Subspace

Follow these steps in order. They connect this computer to the person's
Subspace API, signed in as the person, for the `subspace-tracker` and
`subspace-irc` skills.

Never put a token in chat, in a file or on a command line: the helper keeps
sign-in to itself. Never ask the person for a password or a one-time code.
Ask before you install software or change a setting the person did not
mention.

## 1. Node.js 22 or later

Run `node --version`. If `node` is missing or older than 22, offer to help
the person install the current LTS release:

- **macOS**: `brew install node` with Homebrew, or the installer from
  [nodejs.org](https://nodejs.org/).
- **Windows**: `winget install OpenJS.NodeJS.LTS` in PowerShell.
- **Linux**: the distribution's package manager when it offers Node.js 22 or
  later, otherwise [nodejs.org](https://nodejs.org/).

Then the person quits and starts a new session, so that the client finds
`node`: the plugin's MCP server runs with it. A desktop app must be quit and
reopened.

## 2. The Subspace address

The address of the Subspace API is the address of the person's Subspace web
app, such as `https://subspace.example.com`.

In Claude Code the plugin asked for it when it was enabled, and it is:
`${user_config.api_url}`

If that line shows a placeholder or nothing in place of an address, as it
does in Codex, ask the person for their Subspace address.

In Claude Code the plugin's server uses the plugin's address, so it must be
set and must match the address you use below. If it is unset or wrong, the
person sets it with `/plugin configure subspace@subspace`, or, with their
agreement, run
`echo '{"api_url": "<address>"}' | claude plugin configure subspace@subspace --values-stdin`.
Claude Code then asks to be restarted.

## 3. Sign in and save the settings

The plugin's folder is two folders above this skill's folder (this file is
`<plugin>/skills/subspace-setup/SKILL.md`). In Claude Code it is
`${CLAUDE_PLUGIN_ROOT}`. Run, with the address from step 2:

```sh
node "<plugin>/bin/subspace_token.mjs" --setup --api-url <address>
```

On Windows run the same in PowerShell. The helper reads the API's public
`/config.json`, picks the sign-in method (a paired Subspace Desktop first,
otherwise the first method the API offers that works here), signs in,
checks the account, saves `~/.subspace/agent.json` and copies the helpers to
`~/.subspace/bin/`. Add `--sign-in pairing`, `workos`, `entra` or `dev` only
when the person wants that method; in Claude Code, the plugin's sign-in
option is `${user_config.sign_in}`, and a method other than `auto` there
must be passed here too.

What each method may need:

- **Device pairing**: this computer must already be paired with this API in
  Subspace Desktop. If it is not, ask the person to pair it in Desktop with
  their deployment's invite, then run the command again. If the helper finds
  several paired profiles, follow its message.
- **WorkOS**: the helper opens the browser for the person to sign in and
  waits until they have, so give the command a few minutes to finish.
- **Microsoft Entra**: the helper uses the Azure CLI (`az`). If the CLI is
  missing, help the person install it. If the CLI is not signed in, the
  helper prints an `az login --tenant <tenant> --allow-no-subscriptions`
  line: ask the person to run it themselves (in PowerShell on Windows), then
  run the command again.
- **Development sign-in**: nothing; it is only for a development API.

If the helper refuses because `~/.subspace/agent.json` names another API,
tell the person which API it names and ask whether to replace it. Replacing
moves every local agent and the IRC helper on this computer to the new API.
Only after they agree, run the command again with `--replace` added.

On success the helper prints one line of JSON with `api_url`, `mcp_url`,
`sign_in`, `account`, `helper` (the installed helper's path) and `settings`.
Tell the person the account's name and e-mail address and the sign-in
method.

## 4. Connect the client

- **Claude Code**: the person types `/mcp` and reconnects the plugin's
  `subspace` server, or starts a new session. After changing the plugin's
  address, restart Claude Code.
- **Codex**: register the server with `codex mcp`, using the `helper` and
  `mcp_url` the helper printed:

  ```sh
  codex mcp add subspace -- node "<helper>" --mcp-stdio --mcp-endpoint <mcp_url>
  ```

  The registration replaces the plugin's own `subspace` server, which Codex
  limits to some of the tools. If `codex mcp get subspace` already shows a
  registration (from the skills installer, for example) that runs another
  helper or address, ask the person before replacing it with
  `codex mcp remove subspace` and the command above. Then the person starts
  a new Codex session.
- **OpenCode** (optional): add the server to `mcp` in
  `~/.config/opencode/opencode.json`, keeping every other setting, with the
  `helper` and `mcp_url` the helper printed:

  ```json
  {"mcp": {"subspace": {"type": "local", "enabled": true,
    "command": ["node", "<helper>", "--mcp-stdio", "--mcp-endpoint", "<mcp_url>"]}}}
  ```

- **Claude Desktop** (optional, for cards you can answer in chat): add
  `mcpServers.subspace` to `claude_desktop_config.json` (in
  `~/Library/Application Support/Claude/` on macOS, `%APPDATA%\Claude\` on
  Windows, `~/.config/Claude/` on Linux), keeping every other setting:

  ```json
  {"mcpServers": {"subspace": {"command": "<absolute path of node>",
    "args": ["<helper>", "--mcp-stdio", "--mcp-endpoint", "<mcp_url>"]}}}
  ```

  Claude Desktop starts with its own `PATH`, so give `node` by its absolute
  path (`command -v node`, or `(Get-Command node).Source` in PowerShell).
  The person quits and reopens Claude Desktop.

From a Subspace checkout,
`./install.sh skills --agents opencode,claude-desktop --name "<Name>"`
(Windows: `.\install.ps1 skills ...`) registers both as well.

## 5. Check

Call `subspace_whoami`. It should show the person's account with
`kind: "human"`. You are their local agent: start every text you write in
the tracker with `**On behalf of <Name> (<your exact model and version>):**`,
and pass `--as "<your exact model and version>"` to the IRC helper. The
`subspace-tracker` and `subspace-irc` skills hold the rest of the rules.

## Troubleshooting

| What you see | What to do |
| --- | --- |
| `node` not found, or the `subspace` server does not start | Step 1, then a new session. A desktop app needs `node` on the `PATH` it starts with. |
| The server says Subspace is not set up on this computer | Steps 3 and 4. In Codex the plugin's server sees `HOME` and `PATH` but not `SUBSPACE_HOME` or other `SUBSPACE_*` variables, so its settings must be in `~/.subspace/agent.json`. |
| 401 with device pairing | Check that Desktop is paired with the same API address and that the device is still active. If it was revoked, enrol again in Desktop. |
| 401 with WorkOS | Ask the person to run `node ~/.subspace/bin/subspace_token.mjs --login` and sign in in the browser. |
| 401 with Entra | Ask the person to run the `az login …` line the helper prints. If it still fails, the API's Entra app registration may not let the Azure CLI request its scope: that is for the API's administrator. |
| 401 with development sign-in | Check that the API offers development sign-in and, for an installed fleet, that its tunnel runs (`./install.sh tunnel --background`). |
| 403 | The account may not do that, or is not a member yet. Tell the person. |
| Two `subspace` servers, or every tool twice | In Claude Code the plugin's server runs beside one registered with `claude mcp` (`claude mcp get subspace`). Keep one: ask the person, then run `claude mcp remove --scope user subspace` or disable the plugin. |
| Answers as text, not cards | Cards show only in hosts that render MCP Apps. See [Cards and answers](../../README.md#cards-and-answers). |
