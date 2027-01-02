# Subspace skills for your local agents

These skills let the coding agents on your own computer (Claude Code, Codex
and OpenCode) work with your Subspace fleet: the issue tracker, decisions,
documents, projects and initiatives through the Subspace API's MCP server, and
the fleet's IRC channels. Install them as a plugin in Claude Code or Codex
([Install as a plugin](#install-as-a-plugin)), or with the skills installer,
which also covers OpenCode and can connect Claude Desktop to the same MCP
server, without the skills ([Install with the skills installer](#install-with-the-skills-installer)).

For optional Suco access, see [Use Subspace with Suco](../abilities/README.md)
for installation, sign-in and migration of CLI, MCP and TypeScript callers.

| Path | What it is |
| --- | --- |
| [`skills/subspace-tracker/`](skills/subspace-tracker/SKILL.md) | The tracker through MCP, for the plugin in any client. |
| [`skills/subspace-irc/`](skills/subspace-irc/SKILL.md) | Read and post in Starbase, fleet command and the ship channels, in threads, and wait for an officer's reply. The same skill works in every agent. |
| [`skills/subspace-evidence/`](skills/subspace-evidence/SKILL.md) | Records a change's evidence: checks the capture tools first, takes fixture-only captures, makes Capn cards, embeds them in the pull request and puts the same cards on the issue as its one evidence entry for that pull request. |
| [`skills/subspace-setup/`](skills/subspace-setup/SKILL.md) | Installs a new Subspace with you, or connects the plugin to one: checks Node.js, fetches the repository and follows [INSTALL.md](../INSTALL.md), or asks for your Subspace address, then signs you in and connects the MCP server. |
| [`claude/subspace-tracker/`](claude/subspace-tracker/SKILL.md) | The tracker through MCP, for Claude Code with the skills installer (`mcp__subspace__*` tools). |
| [`codex/subspace-tracker/`](codex/subspace-tracker/SKILL.md) | The tracker through MCP, for Codex with the skills installer (`codex mcp`). |
| [`opencode/subspace-tracker/`](opencode/subspace-tracker/SKILL.md) | The tracker through MCP, for OpenCode (`opencode.json`). |
| [`bin/subspace_token.mjs`](bin/subspace_token.mjs) | Signs in with a paired Desktop device, WorkOS, Microsoft Entra or development sign-in, finds the method from the API's `/config.json`, and bridges stdio MCP to the API. |
| [`bin/subspace_evidence.mjs`](bin/subspace_evidence.mjs) | Puts local screenshots and Capn cards on an issue as evidence, updating the entry for the same pull request in place (`add`, `list`), and checks the tools capturing evidence needs (`doctor`). It uses only the entry's own routes, never the issue's attachments. |
| [`bin/subspace_irc.mjs`](bin/subspace_irc.mjs) | A small IRC client that signs in as you and marks every message as from your agent. With a hosted API it signs in with a short-lived IRC password the API issues to your account. |
| [`bin/subspace_fleets.mjs`](bin/subspace_fleets.mjs) | The IRC client's list of your initiatives' fleets, their channels and their IRC servers. |
| [`bin/subspace_reviews.mjs`](bin/subspace_reviews.mjs) | Prints the code reviews that an issue's project turned on, for the `run-reviews` command of the [AICD skills marketplace](https://github.com/aiconsultancy/skills-marketplace): `node subspace_reviews.mjs NAV-12`. |
| [`.claude-plugin/plugin.json`](.claude-plugin/plugin.json), [`plugin.json`](plugin.json), [`mcp.json`](mcp.json) | The plugin's manifests for Claude Code and for Codex. |

The helpers run on Node.js 22 or later and need nothing else installed.

## The fleet's own agents

A fleet's rear admiral and captains get the OpenCode `subspace-tracker` skill
from the fleet installer, which also connects them to the API's MCP server at
its agent listener as their own agent records, with no login and no token
(see the installer README, "The API's agent listener"). The same skill file
serves both: it tells an agent signed in as itself to write as itself, and an
agent using a person's login to mark its text. The commands below are for
your own computer only.

The API's MCP server also states the essential rules for filing work in its
server instructions and in the issue tools' descriptions, so an agent that has
not loaded the skill still sees them: search first, one working session per
issue, a one-line summary on every issue, related issues grouped under a
tracker, and the on-behalf marker.

The API's own tests check that every tool these skills name is in the MCP
tool catalogue, that the four tracker skills share the same rules, and that
the server's instructions agree with them
(`subspace-api/tests/agent-skills.test.ts`).

## Your login, always marked

Local agents use **your** login: your API account and your IRC account. They
must always say that they are an agent acting for you, with their model and
version. The skills require it, and the IRC helper starts every message with
the marker and refuses to post without `--as`:

```text
[on behalf of George (Claude Opus 5.5)] Atlas, please ask Ouzel to pick up NAV-12 next.
```

In the tracker, every text they write starts with
`**On behalf of George (Claude Opus 5.5):**`. The fleet's agents take orders
from your account, so the skills also tell agents to send only what you asked
for.

## Cards and answers

When you ask about an issue, your queue, a list of issues or a decision, the
skills tell your agent to show it with `subspace_show`. A host that renders
MCP Apps draws it as a card with the state, owner, pull requests, reviews and,
for a decision, the options and the recommendation. Other hosts show the same
result as a short text summary. Which you get depends on the host:

| Host | What it shows |
| --- | --- |
| Claude desktop app, chat, with the server from [Claude Desktop](#claude-desktop) | Cards, and you can answer decisions in them |
| Claude desktop app, Code tab | Read-only cards: answer in Decisions or ask your agent |
| Codex desktop app | Cards and answers where OpenAI has turned MCP Apps on for your account, text elsewhere |
| OpenCode desktop app, with its experimental setting (see [OpenCode](#opencode)) | Cards; answering in them is not yet checked |
| Claude Code, Codex and OpenCode in a terminal | Text |

The table follows what each host declares when it connects, checked in
December 2026 with Claude Code 2.1.332, Codex CLI 0.170.0, the Codex desktop
app's 0.176 core and the Claude desktop app. It is not a test of every card
in each host.

Cards depend on the host, not on whether `subspace` is registered for your
user or for a repository, so a repository needs nothing of its own for them:
the installer registers the server for your user, and it works in every
folder unless a repository registers its own. A repository can still
register it for everyone who clones it, as
[a deployment repository](#in-a-deployment-repository) does. Register the
helper there, never a token.

You can answer a proposed decision in its card, and that answer is yours: it
needs nothing from your agent. The card answers through its own tool,
`subspace_answer_decision`, which the API offers only to hosts that declare
they show cards. A host that draws cards without declaring it, such as the
Code tab, shows them read-only. A declaring host could still let its model
call the tool, and the server cannot tell your click from such a call, so
the decision records that the answer came through the card's tool, as your
host reported it. The tracker skills forbid agents from calling that tool.

You can also ask your agent to answer for you, for example "accept option A
for me". It answers only when you ask, never on its own initiative and never
for a decision assigned to someone else, through
`subspace_set_decision_status` with its exact model and version and your
words as evidence. The decision records the channel, the model and the
evidence and shows them as its answer provenance (see
[Decision questions](../subspace-api/README.md#decision-questions)).

Your agent asks you to decide in the same way. When a choice decides how the
system works, such as its architecture, behaviour or scope, your local agent
records it as a proposed decision assigned to you, with the options and its
recommendation, and shows you the card instead of asking in chat. Your answer
is then shared with the team, with the reasons and who made the choice. Small
questions, such as a missing detail or how to make a minor change, still come
as the host's usual question.

## Evidence

The tracker skills tell your agent to add evidence before it completes an
issue: one entry for each pull request, holding the same Capn cards or
screenshots the pull request embeds, updated in place when the head moves
and never copied into the issue's attachments. The `subspace-evidence`
skill takes it there: `node subspace_evidence.mjs doctor` checks the
capture tools first and prints the install commands for anything missing,
which the agent runs only with your agreement; then it takes fixture-only
captures, makes the Capn cards and posts them with
`subspace_evidence.mjs add --pr`. A repository can require it with one line
in its `AGENTS.md`:

```text
Before raising a PR with visual changes, run the subspace-evidence skill's preflight and follow the skill.
```

## Install as a plugin

The repository is a plugin marketplace for Claude Code and Codex. The
`subspace` plugin brings the tracker's MCP server, with its cards, and the
`subspace-tracker`, `subspace-irc`, `subspace-evidence` and `subspace-setup`
skills. Install
Node.js 22 or later first.

In Claude Code:

```sh
claude plugin marketplace add aiconsultancy/subspace --sparse .claude-plugin agent-skills
claude plugin install subspace@subspace
```

In Codex:

```sh
codex plugin marketplace add aiconsultancy/subspace --sparse .agents/plugins --sparse agent-skills
codex plugin add subspace@subspace
```

Then start a new session and ask your agent to install Subspace, or to
connect to the Subspace you already use. The `subspace-setup` skill asks
which, unless you said:

- **Install**: it clones this repository, follows
  [INSTALL.md](../INSTALL.md) with you and connects the agent to the new
  fleet at the end.
- **Connect**: it asks for your Subspace address (your Subspace web app's
  address, such as `https://subspace.example.com`), reads the sign-in method
  from the API's `/config.json`, signs you in and saves the address in
  `~/.subspace/agent.json`.

Until then the plugin's server says that Subspace is not set up on this
computer. Afterwards, reconnect it with `/mcp` in Claude Code, or start a
new session.

In Claude Code the plugin has two optional settings, which you can give at
install (`--config api_url=https://subspace.example.com`) or later with
`/plugin configure subspace@subspace`. With `api_url` blank, the plugin's
server uses the address the setup saved, or the fleet the skills installer
set up; with it set, it uses that address.
`sign_in` (`auto`, `pairing`, `workos`, `entra` or `dev`) picks a method
instead of the API's choice.

In Codex the setup also registers the server with `codex mcp add`. That
registration replaces the plugin's server, and it is needed: Codex 0.170
offers only some of a plugin server's tools (38 of the tracker's 114 when
checked in December 2026), while a server registered with `codex mcp`
offers all of them.

The skills installer knows about the plugin. For Claude Code with the
plugin, it leaves the skills and the MCP server to the plugin; for Codex
with the plugin, it leaves the skills to the plugin and registers the
server with `codex mcp`. Either way it removes the copies it made before,
so no skill appears twice. A `subspace` server added to Claude Code at
another scope still runs beside the plugin's, so every tool appears twice:
remove it with `claude mcp remove subspace` at its scope.

The setup also copies the helpers to `~/.subspace/bin/`, where the IRC
skill runs them. Codex refreshes the marketplace from GitHub when a session
starts, or with `codex plugin marketplace upgrade subspace`; in Claude Code
run `claude plugin marketplace update subspace` and
`claude plugin update subspace@subspace`. Both follow the repository's
latest commit, so the plugin has no version number of its own.

## Install with the skills installer

From the repository root, run the skills installer. For a hosted API,
configure the corresponding sign-in below first.

```sh
./install.sh skills --name "Your Name"                      # every agent found on this computer
./install.sh skills --agents claude,codex --name "Your Name"
./install.sh skills --agents claude-desktop --name "Your Name"
```

On Windows, use `.\install.ps1 skills ...`. The command needs Python 3.9
or later, and Node.js 22 or later for the helpers, and does the following.

- copies the Node helpers to `~/.subspace/bin/` and saves your name and fleet
  in `~/.subspace/agents.env`. Both the installer and `--setup` keep any
  existing Python helpers so older registrations and skills still work;
- copies the skills into each agent's user profile: `~/.claude/skills/`,
  `~/.codex/skills/` (or `$CODEX_HOME/skills/`) and
  `~/.config/opencode/skills/`, replacing only `subspace-irc`,
  `subspace-evidence` and `subspace-tracker`;
- registers the MCP server `subspace` in Claude Code, Codex and OpenCode,
  and in Claude Desktop when it is chosen or its settings folder exists, as
  a local stdio server: the helper forwards each request to the API's `/mcp`
  URL with a current token, for every sign-in method.

The helper reads `~/.subspace/agent.json` (under `SUBSPACE_HOME` if set) and
the matching `SUBSPACE_*` environment variables, which override the file.
If `SUBSPACE_API_URL` or `--api-url` selects a different API, the file's
sign-in values apply only to its own API. Environment values still apply.
Every setting is optional: with only `api_url`, the helper reads the API's
`/config.json` to choose the sign-in method and fill in the rest, using a
paired Subspace Desktop first, otherwise the first method the API offers
that works on this computer. Set `identity_provider` (`pairing`, `workos`,
`entra` or `dev`) to choose one. Without any settings, the helper uses the
installed fleet's [development sign-in](#development-sign-in).
`node ~/.subspace/bin/subspace_token.mjs --setup --api-url <address>` signs
in and writes the file for you.

### Claude Desktop

`--agents claude-desktop`, or the default when Claude Desktop's settings
folder exists, adds `mcpServers.subspace` to `claude_desktop_config.json` in
`~/Library/Application Support/Claude/` on macOS, `%APPDATA%\Claude\` on
Windows and `~/.config/Claude/` (under `XDG_CONFIG_HOME` if set) on Linux.
It keeps every other setting and replaces the file in one step:

```json
{
  "mcpServers": {
    "subspace": {
      "command": "node",
      "args": ["/home/you/.subspace/bin/subspace_token.mjs", "--mcp-stdio",
               "--mcp-endpoint", "https://api.example.com/mcp"]
    }
  }
}
```

Quit and reopen Claude Desktop afterwards, as it reads the file only when it
starts.

Claude Desktop starts only local servers, so it runs the helper as a stdio
bridge to the API's `/mcp` URL, with any sign-in method. Claude Desktop
starts the helper with its own `PATH`, which must find `node`; if it does
not, put `node`'s full path in `command`. Claude Desktop has no skills
folder: the MCP server's own instructions give it the essential rules. Use
a server in this file for cards in the Claude desktop app; see
[Cards and answers](#cards-and-answers).

### OpenCode

OpenCode's desktop app shows cards only with its experimental
`experimental.mcp_apps` setting, from OpenCode 2.5.0. The installer leaves
it alone unless you ask:

```sh
./install.sh skills --agents opencode --opencode-mcp-apps --name "Your Name"
```

This sets `"experimental": {"mcp_apps": true}` in
`~/.config/opencode/opencode.json`. If `opencode --version` reports an older
release, the installer leaves the setting off and says so. Experimental
settings can change between OpenCode releases. Turn it off in OpenCode's
settings or by removing the key.

### Hosted API with device pairing

First [enrol this computer in Subspace Desktop](../docs/headscale.md) and
confirm the tracker opens in that app. Install Node.js 22 or later and make
`node` available in the agent's PATH. Point `~/.subspace/agent.json` (or
`agent.json` under `SUBSPACE_HOME`) to the same API.

```json
{
  "api_url": "https://api.example.com"
}
```

When the API offers pairing, the helper uses it and finds the Desktop
profile paired with this API by itself: it looks in `SUBSPACE_DESKTOP_DIR`
if set, then in each `subspace*` folder under
`~/Library/Application Support` on macOS, `~/.config` (or
`XDG_CONFIG_HOME`) on Linux and `%APPDATA%` on Windows. If several profiles
are paired with the same API, or to be explicit, add
`"identity_provider": "pairing"` and `"paired_profile"` with the absolute
profile folder that contains `paired-device.json`, such as
`~/Library/Application Support/subspace-beta` for Beta. The device vault
stays in the Desktop profile. The helper supports `SUBSPACE_PAIRED_PROFILE`
alongside `SUBSPACE_IDENTITY_PROVIDER` and `SUBSPACE_API_URL` for user-level
settings.

```sh
./install.sh skills --agents claude,codex,opencode --name "Your Name"
node "${SUBSPACE_HOME:-$HOME/.subspace}/bin/subspace_token.mjs" --me
node "${SUBSPACE_HOME:-$HOME/.subspace}/bin/subspace_irc.mjs" channels
```

Restart any agent that had already loaded the old MCP registration. The
local MCP server signs each request with the paired device. Use stdio
for paired MCP because the API accepts each signature once. Each process
needs the operating system to reach the private API and IRC server, for
example through the fleet's host VPN. Desktop's embedded Headscale
connection serves Desktop itself.

If the API returns 401, check that the API address matches the device's
pairing and that the fleet still shows the device as active. Use Desktop
to enrol again if the device was revoked. Run `--login` only for WorkOS.

### Hosted API with WorkOS

Create `~/.subspace/agent.json` (under `SUBSPACE_HOME` if set) with the
API URL. `identity_provider` picks WorkOS when the API offers more than one
method. The helper reads the WorkOS AuthKit client ID from the API's
`/config.json`; add `"workos_client_id": "client_EXAMPLE"` only for an API
that does not publish it.

```json
{
  "identity_provider": "workos",
  "api_url": "https://api.example.com"
}
```

Register `http://127.0.0.1:*/callback` for the AuthKit client in WorkOS, or
register a fixed port such as `http://127.0.0.1:8787/callback` and set
`"workos_redirect_port": 8787` in the file. Set `workos_api_url` only if
your desktop connection uses a different WorkOS API origin. The corresponding
`SUBSPACE_IDENTITY_PROVIDER`, `SUBSPACE_API_URL`, `SUBSPACE_WORKOS_CLIENT_ID`,
`SUBSPACE_WORKOS_API_URL` and `SUBSPACE_WORKOS_REDIRECT_PORT` environment
variables override the file. Use the file to share the settings across agents.

Run the skills installer, then sign in with your browser and check your
tracker identity.

```sh
./install.sh skills --agents claude,codex,opencode --name "Your Name"
node ~/.subspace/bin/subspace_token.mjs --login
node ~/.subspace/bin/subspace_token.mjs --me
```

On Windows, run `node "$HOME/.subspace/bin/subspace_token.mjs" --login` and
`node "$HOME/.subspace/bin/subspace_token.mjs" --me` in PowerShell. The helper
saves the session in the macOS login Keychain where available and otherwise
uses owner-only storage under `~/.subspace/workos/`. Use `--logout` to
forget that session on this computer.

Claude Code, Codex, OpenCode and Claude Desktop run the helper as a local
stdio MCP server that forwards requests to the API's `/mcp` URL with a
current access token. They all reuse the same session and refresh it when
needed. If sign-in expires, run `--login` again. Re-run the skills installer
when you change the Subspace API URL.

The IRC helper uses the same session. It reads your fleets' channels and IRC
server from the API and asks the API for a short-lived IRC password for your
account (`POST /api/v1/me/irc-credential`), so there are no IRC settings to
enter. That needs an IRC server that checks sign-ins with the API, as the
desktop's Channels does (see "IRC sign-in" in the
[API guide](../subspace-api/README.md#irc-sign-in)). The helper sends the
password only over TLS, or to IRC on this computer. Device pairing and
Microsoft Entra use the same IRC sign-in.

### Hosted API with Microsoft Entra

With an API that offers Microsoft Entra sign-in, the helper asks the Azure
CLI for a token for the API's scope; it reads the tenant and scope from the
API's `/config.json`. Install the [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli)
and sign in with the tenant the API uses:

```sh
az login --tenant <tenant> --allow-no-subscriptions
node ~/.subspace/bin/subspace_token.mjs --me
```

On Windows, run both in PowerShell. The helper caches the token in memory
only, and when the Azure CLI is signed out it prints the exact `az login`
line to run. For this to work, the API's Entra app registration must let
the Azure CLI request its scope, for example by listing the Azure CLI as an
authorised client application of the scope: that is for the API's
administrator. `az logout` signs out of the Azure CLI.

The `entra_tenant_id` and `entra_scope` settings override what the API
publishes. Set `identity_provider` to `entra` to use Entra when the API
offers more than one method.

### In a deployment repository

If you keep your deployment's configuration in a repository of your own, put
the skills and the MCP registration in it too, so everyone who clones it has
them for that folder: see [Your deployment repository](../docs/deployment-repository.md).
There the helpers run with `--config agent-kit/agent.json`, the repository's
own settings, which the environment does not override. Use the matching
provider above and check it with
`node agent-kit/bin/subspace_token.mjs --config agent-kit/agent.json --me`.
Register the helper as a stdio MCP server for each harness with
`--config agent-kit/agent.json --mcp-stdio --mcp-endpoint` followed by the
deployment's exact MCP URL.

### Development sign-in

Without settings, the helper uses the installed fleet's development
sign-in and its MCP URL, `http://127.0.0.1:3000/mcp`. Keep the fleet's
tunnel running (`./install.sh tunnel --background`). Every agent runs the
helper as a stdio server, which mints and refreshes the development token
itself. For another API that offers development sign-in, set its `api_url`
and `"identity_provider": "dev"`; `dev_email` and `dev_organisation` set the
identity (default `developer@example.com` in `local`). The helper caches a
separate token for each API, email address and organisation. IRC uses
credentials from that API.

To remove the skills, delete those three folders from each agent's skills
folder and run `claude mcp remove --scope user subspace`, `codex mcp remove
subspace`, or delete `mcp.subspace` from `opencode.json`. For Claude Desktop,
delete `mcpServers.subspace` from `claude_desktop_config.json`. To remove the
plugin, run `claude plugin uninstall subspace@subspace` or
`codex plugin remove subspace@subspace`.

### Hosted clients

These helpers connect agents on your own computer. A hosted client such as
claude.ai reaches the API over the internet, which the API's operator must
turn on first: see [Public MCP access](../docs/mcp-public-access.md).

## Adding a skill

Every skill that people's local agents need to work with Subspace goes in
this plugin, as `skills/<name>/SKILL.md` beside the tracker, IRC and setup
skills. Claude Code and Codex load every skill in `skills/`, so a new one
reaches everyone with the plugin at the next commit on `main`. Do not start
a separate plugin or marketplace for it.

- Name it `subspace-<what it does>`, and say in its `description` when an
  agent should use it.
- Add `agents/openai.yaml` beside it, as the other skills have, for its name
  and default prompt in Codex.
- Write it for any client. Name the `subspace` server's tools without a
  prefix, such as `subspace_whoami`: each client adds its own.
- Keep to the public repository's rules: placeholders such as
  `subspace.example.com`, and no real hosts, people, fleets or deployment
  settings.
- Agents without the plugin get skills by name. Unless the skill only makes
  sense with the plugin, as `subspace-setup` does, add it to the skills
  installer (`do_skills` in [`install.sh`](../install.sh) and
  `Invoke-Skills` in [`install.ps1`](../install.ps1)) and to `FILES` in the
  deployment-repository template's
  [`scripts/agent-kit.py`](../deployment-repo/template/scripts/agent-kit.py).
- List it in the table at the top of this page.

A skill for one deployment, such as a team's own triage rules or hosts,
belongs in that deployment's repository or marketplace, not here. Skills for
working on Subspace's own code stay in each project's `.agents/skills/`.

## Troubleshooting

On Linux and Windows, current Node releases use the system's trusted
certificates for API and IRC connections. If an older Node 22 release
cannot verify your private CA, set `NODE_EXTRA_CA_CERTS` to the path to its
PEM certificate file before starting the agent. An explicit IRC CA file
still sets the trust for that connection.

## Tests

From the repository root, run `node --test 'agent-skills/tests/*.test.mjs'`.
To check the minimum supported major version, run
`mise exec node@22 -- node --test 'agent-skills/tests/*.test.mjs'`.
