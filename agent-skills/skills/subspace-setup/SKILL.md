---
name: subspace-setup
description: Install a new Subspace, or connect this agent to one that is already running, in Claude Code or Codex (and optionally OpenCode or Claude Desktop) - check Node.js, fetch the Subspace repository and run its installer with the person, or ask for the Subspace address, then sign in with device pairing, WorkOS, Microsoft Entra or development sign-in and connect the subspace MCP server. Use when the person asks to install, set up, connect or repair Subspace, when the subspace tools are missing, when the subspace server says Subspace is not set up on this computer, or when sign-in fails.
---

# Set up Subspace

Follow these steps in order. They install a new Subspace or join one that is
already running, then connect this computer to its API, signed in as the
person, for the `subspace-tracker` and `subspace-irc` skills.

The plugin's folder, `<plugin>` below, is two folders above this skill's
folder (this file is `<plugin>/skills/subspace-setup/SKILL.md`). In Claude
Code it is `${CLAUDE_PLUGIN_ROOT}`.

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

## 2. Join a Subspace, or install one

In Claude Code, the plugin's address setting is:
`${user_config.api_url}`

If that line shows an address and the person has neither asked to install
a new Subspace nor named another address, they are joining the Subspace at
that address: go to step 3. Otherwise, as in Codex, where the line shows a
placeholder, ask the person which they want, unless they have already said:

- **Join a Subspace that is already running**, such as their team's. Ask for
  its address, which is the address of its web app, such as
  `https://subspace.example.com`, and go to step 3.
- **Install a new Subspace**: a fleet of coding agents on a VM, in their
  cloud or on this computer, with the fleet's IRC server and the Subspace
  API, connected to the Subspace desktop app. Go to step 2a.

To repair a computer that was set up before,
`node "<plugin>/bin/subspace_token.mjs" --describe` shows the API it uses;
go to step 3 with that address.

### 2a. Install a new Subspace

The installer and its guide, `INSTALL.md`, are in the Subspace repository,
not in this plugin.

1. **Check what this computer uses now.** If `~/.subspace/agent.json`
   exists, or in Claude Code the plugin's address setting above shows an
   address, this computer's agents already use that API (`api_url` in the
   file), and the installer keeps them there rather than moving them to the
   new fleet. If instead `~/.subspace/agents.env` names a fleet
   (`SUBSPACE_TARGET`), they use that installed fleet's API. Tell the
   person, and ask whether their agents should move to the new fleet or
   stay where they are.
2. **Get the repository.** If the current folder is a Subspace checkout (it
   has `INSTALL.md` and `install.sh`), use it. Otherwise check that `git`
   works, ask the person where to keep the repository (suggest a `subspace`
   folder in the current folder), and clone it there:

   ```sh
   git clone https://github.com/aiconsultancy/subspace.git <folder>
   ```

   If the folder already holds a Subspace checkout, ask before updating it
   with `git -C <folder> pull --ff-only`.
3. **Include human-controlled crew in the setup questions.** With
   repositories, ask “Do you want a human-controlled ship for direct
   OpenCode sessions?” Default to **no**. If yes, ask only how many crew
   (1 to 20) and their names. Check the count and names, choose a unique
   liaison name and show it in the plan. Pass the list once, for example
   `--human-crew 'Liaison=Pilot,Nova'`. Do not include those slots in
   `--crew-names` or ask about individual scheduling. People direct these
   sessions. The captain observes progress and blockers and relays messages
   during existing turns. Keep existing rosters on reruns unless asked to
   change them.
4. **Follow `INSTALL.md`.** Read `<folder>/INSTALL.md` from start to end
   before you run anything, then follow it, starting with its note for
   coding agents: ask every question at once, confirm the plan once, then
   run the installer to the end. Run its commands from `<folder>`, with
   `install.ps1` in PowerShell on Windows. In Codex, the clone and the
   installer need the network and change files outside the current folder,
   so Codex may ask the person to approve them. For a VM on this computer,
   use `--local` (with `--demo` for the demo data), not the local demo
   (`--local-demo`): the local demo's services are reachable only through
   Subspace Desktop's own network, so this agent could not connect to it.
5. **Answer the question about local agent skills.** This plugin is the
   form those skills take in this agent, so the answer to `INSTALL.md`'s
   question includes this agent; ask about the person's other agents as
   usual. If the person moves their agents, it also includes every agent
   that was set up for the previous API: one left out stays pinned to that
   API and stops with "The Subspace MCP URL changed". If they kept their
   agents where they are, the answer is no instead.

   If they move their agents, then once the fleet is installed, rename
   `~/.subspace/agent.json`, if there is one, to `agent.json.previous`:
   before the `--setup` that `INSTALL.md` asks for with a hosted API, or
   otherwise just before you run `install.sh skills`. In Claude Code, also
   reset the plugin's settings, so that its server uses the new fleet:
   `echo '{"api_url": "", "sign_in": "auto"}' | claude plugin configure subspace@subspace --values-stdin`
   (or `/plugin configure subspace@subspace`).

   `<target>` below is the fleet whose API the agents use: the install's
   `--target` (`subspace-fleet` if it had none), or, if the install used
   `--api-target <name>`, that `<name>`: the fleet that runs the API. Run
   `install.sh skills` with `--target <target>`. It finds the plugin: it
   leaves the skills, and in Claude Code the MCP server too, to the plugin,
   and saves which fleet to use and the person's name, which the plugin's
   server reads. In Codex it registers the server with `codex mcp`.
   `INSTALL.md` says when this computer also needs the `--setup` from "Sign
   in and save the settings" first, such as for a hosted API.
6. **Then connect.** If the person kept their agents where they are, this
   agent stays connected to that API: stop here. Otherwise, when the
   installer and the steps `INSTALL.md` lists after it are done, go to
   "Connect the client". Unless the fleet uses a hosted API, start the
   tunnel first, if it is not running already:
   `./install.sh tunnel --target <target> --background`, or
   `.\install.ps1 tunnel --target <target> --background` on Windows.

7. **Check hosted Stargate reads.** For a hosted fleet, follow
   `<folder>/docs/headscale.md` under “Stargate web reads”. Match the
   installed HTTPS origin to the trusted Stargate registration on the API
   host. Check that the API host can reach that origin over the private
   network, is allowed by the gateway's source policy, and trusts its TLS
   certificate. Open an actual crew diff in the signed-in web app using an
   account with a fleet grant and verify refusal for an account without one.
   Record the outcome before reporting the installation complete.

## 3. Sign in and save the settings

Run, with the address from step 2:

```sh
node "<plugin>/bin/subspace_token.mjs" --setup --api-url <address>
```

On Windows run the same in PowerShell. The helper reads the API's public
`/config.json`, picks the sign-in method (a paired Subspace Desktop first,
otherwise the first method the API offers that works here), signs in,
checks the account, saves `~/.subspace/agent.json` and copies the helpers to
`~/.subspace/bin/`. Add `--sign-in pairing`, `workos`, `entra` or `dev` only
when the person wants that method. In Claude Code, the plugin's sign-in
option is `${user_config.sign_in}`: if it is not `auto` and this is the API
the person used it with, pass that method, unless they want another.

In Claude Code, the plugin's own settings win over what this step saves.
If its address, `${user_config.api_url}`, is not blank, or its sign-in
option, `${user_config.sign_in}`, is not `auto`, ask the person, then reset
both, so that its server uses what this step saved: with
`/plugin configure subspace@subspace`, or by running
`echo '{"api_url": "", "sign_in": "auto"}' | claude plugin configure subspace@subspace --values-stdin`.
Claude Code then asks to be restarted.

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
  address, restart Claude Code. If `claude mcp get subspace` shows a server
  registered earlier, by the skills installer for example, it runs beside
  the plugin's and every tool shows twice; so do skills copied earlier to
  `~/.claude/skills/subspace-tracker` and `~/.claude/skills/subspace-irc`.
  Ask the person, then remove the server with
  `claude mcp remove --scope <scope> subspace`, using the scope
  `claude mcp get subspace` shows, and delete those two folders.
- **Codex**: register the server with `codex mcp`, using the `helper` and
  `mcp_url` the helper printed. After step 2a, `install.sh skills` has done
  this already.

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
`kind: "human"`, on the Subspace they meant:
`node "<plugin>/bin/subspace_token.mjs" --describe --api-url '${user_config.api_url}'`
shows the API in use (in Codex the last value stays as written, and the
helper ignores it).
You are their local agent: start every text you write in the tracker with
`**On behalf of <Name> (<your exact model and version>):**`, and pass
`--as "<your exact model and version>"` to the IRC helper. The
`subspace-tracker` and `subspace-irc` skills hold the rest of the rules.

After installing or upgrading a hosted fleet whose setup enabled channel
status, open its Starbase and a ship channel in Channels. Verify that each shows
the briefing from its assigned officer after an ordinary work turn.

## Troubleshooting

| What you see | What to do |
| --- | --- |
| `node` not found, or the `subspace` server does not start | Step 1, then a new session. A desktop app needs `node` on the `PATH` it starts with. |
| The server says Subspace is not set up on this computer | Steps 3 and 4. In Codex the plugin's server sees `HOME` and `PATH` but not `SUBSPACE_HOME` or other `SUBSPACE_*` variables, so its settings must be in `~/.subspace/agent.json`. |
| 401 with device pairing | Check that Desktop is paired with the same API address and that the device is still active. If it was revoked, enrol again in Desktop. |
| 401 with WorkOS | Ask the person to run `node ~/.subspace/bin/subspace_token.mjs --login` and sign in in the browser. |
| 401 with Entra | Ask the person to run the `az login …` line the helper prints. If it still fails, the API's Entra app registration may not let the Azure CLI request its scope: that is for the API's administrator. |
| 401 with development sign-in | Check that the API offers development sign-in and, for an installed fleet, that its tunnel runs (`./install.sh tunnel --target <target> --background`). |
| 403 | The account may not do that, or is not a member yet. Tell the person. |
| Two `subspace` servers, or every tool twice | In Claude Code the plugin's server runs beside one registered with `claude mcp` (`claude mcp get subspace`). Keep one: ask the person, then remove the registered server as "Connect the client" describes, or disable the plugin. |
| Answers as text, not cards | Cards show only in hosts that render MCP Apps. See [Cards and answers](../../README.md#cards-and-answers). |
