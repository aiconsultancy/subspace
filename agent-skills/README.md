# Subspace skills for your local agents

These skills let the coding agents on your own computer (Claude Code, Codex
and OpenCode) work with your Subspace fleet: the issue tracker, decisions,
documents, projects and initiatives through the Subspace API's MCP server, and
the fleet's IRC channels. The installer can also connect Claude Desktop to the
same MCP server, without the skills.

| Path | What it is |
| --- | --- |
| [`subspace-irc/`](subspace-irc/SKILL.md) | Read and post in Starbase, fleet command and the ship channels, in threads, and wait for an officer's reply. The same skill works in every agent. |
| [`claude/subspace-tracker/`](claude/subspace-tracker/SKILL.md) | The tracker through MCP, for Claude Code (`mcp__subspace__*` tools). |
| [`codex/subspace-tracker/`](codex/subspace-tracker/SKILL.md) | The tracker through MCP, for Codex (`codex mcp`). |
| [`opencode/subspace-tracker/`](opencode/subspace-tracker/SKILL.md) | The tracker through MCP, for OpenCode (`opencode.json`). |
| [`bin/subspace_token.py`](bin/subspace_token.py) | Uses a paired Desktop device, WorkOS or a development sign-in, and bridges stdio MCP to a hosted API. |
| [`bin/subspace_irc.py`](bin/subspace_irc.py) | A small IRC client that signs in as you and marks every message as from your agent. With a hosted API it signs in with a short-lived IRC password the API issues to your account. |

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
tool catalogue, that the three tracker skills share the same rules, and that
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

## Install

From the repository root, run the skills installer. For a hosted API,
configure the corresponding sign-in below first.

```sh
./install.sh skills --name "Your Name"                      # every agent found on this computer
./install.sh skills --agents claude,codex --name "Your Name"
./install.sh skills --agents claude-desktop --name "Your Name"
```

On Windows, use `.\install.ps1 skills ...`. The command needs Python 3.9
or later and does the following.

- copies the helpers to `~/.subspace/bin/` and saves your name and fleet in
  `~/.subspace/agents.env`;
- copies the skills into each agent's user profile: `~/.claude/skills/`,
  `~/.codex/skills/` (or `$CODEX_HOME/skills/`) and
  `~/.config/opencode/skills/`, replacing only `subspace-irc` and
  `subspace-tracker`;
- registers the MCP server `subspace` in Claude Code, Codex and OpenCode,
  and in Claude Desktop when it is chosen or its settings folder exists.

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
      "command": "python3",
      "args": ["/home/you/.subspace/bin/subspace_token.py", "--mcp-stdio",
               "--mcp-endpoint", "https://api.example.com/mcp"]
    }
  }
}
```

On Windows the command is the full path of your Python. Quit and reopen
Claude Desktop afterwards, as it reads the file only when it starts.

Claude Desktop starts only local servers, so it runs the helper as a stdio
bridge to the hosted `/mcp` URL. The bridge signs in with
[device pairing](#hosted-api-with-device-pairing) or
[WorkOS](#hosted-api-with-workos). Development sign-in has no bridge, so the
installer skips Claude Desktop for it and says so. Claude Desktop starts the
helper with its own `PATH`, which must find `python3` and, for device
pairing, `node`. Claude Desktop has no skills folder: the MCP server's own
instructions give it the essential rules. Use a server in this file for
cards in the Claude desktop app; see [Cards and answers](#cards-and-answers).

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
`agent.json` under `SUBSPACE_HOME`) to the same API and Desktop profile.

```json
{
  "identity_provider": "pairing",
  "api_url": "https://api.example.com",
  "paired_profile": "~/Library/Application Support/subspace"
}
```

Use the absolute profile folder containing `paired-device.json`. Use the
profile for the channel you paired, such as `subspace-beta` for Beta, or
the directory you passed as `SUBSPACE_DESKTOP_DIR`. On Linux the standard
profile is under `~/.config` or `XDG_CONFIG_HOME`, and on Windows it is
under `%APPDATA%` for a standard installation. The device vault stays in
the Desktop profile. The helper supports `SUBSPACE_PAIRED_PROFILE` alongside
`SUBSPACE_IDENTITY_PROVIDER` and `SUBSPACE_API_URL` for user-level settings.

```sh
./install.sh skills --agents claude,codex,opencode --name "Your Name"
python3 "${SUBSPACE_HOME:-$HOME/.subspace}/bin/subspace_token.py" --me
python3 "${SUBSPACE_HOME:-$HOME/.subspace}/bin/subspace_irc.py" channels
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
API URL and the WorkOS AuthKit client ID used by that API.

```json
{
  "identity_provider": "workos",
  "api_url": "https://api.example.com",
  "workos_client_id": "client_EXAMPLE"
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
python3 ~/.subspace/bin/subspace_token.py --login
python3 ~/.subspace/bin/subspace_token.py --me
```

On Windows, run `py "$HOME/.subspace/bin/subspace_token.py" --login` and
`py "$HOME/.subspace/bin/subspace_token.py" --me` in PowerShell. The helper
saves the session in the macOS login Keychain where available and otherwise
uses owner-only storage under `~/.subspace/workos/`. Use `--logout` to
forget that session on this computer.

Claude Code calls the headers helper for the hosted `/mcp` URL. Codex,
OpenCode and Claude Desktop run the helper as a local stdio MCP server that
forwards requests to the same hosted URL with a current access token. They
all reuse the same session and refresh it when needed. If sign-in expires,
run `--login` again. Re-run the skills installer when you change the
Subspace API URL.

The IRC helper uses the same session. It reads your fleets' channels and IRC
server from the API and asks the API for a short-lived IRC password for your
account (`POST /api/v1/me/irc-credential`), so there are no IRC settings to
enter. That needs an IRC server that checks sign-ins with the API, as the
desktop's Channels does (see "IRC sign-in" in the
[API guide](../subspace-api/README.md#irc-sign-in)). The helper sends the
password only over TLS, or to IRC on this computer.

### In a deployment repository

If you keep your deployment's configuration in a repository of your own, put
the skills and the MCP registration in it too, so everyone who clones it has
them for that folder: see [Your deployment repository](../docs/deployment-repository.md).
There the helpers run with `--config agent-kit/agent.json`, the repository's
own settings, which the environment does not override. Use the matching
provider above and check it with
`python3 agent-kit/bin/subspace_token.py --config agent-kit/agent.json --me`.
For pairing, register the helper as a stdio MCP server for each harness
with `--config agent-kit/agent.json --mcp-stdio --mcp-endpoint` followed by
the deployment's exact MCP URL.

### Development sign-in

The default `dev` mode uses the installed fleet and registers
`http://127.0.0.1:3000/mcp`. Keep the fleet's tunnel running
(`./install.sh tunnel --background`). Claude Code calls the helper itself.
Codex and OpenCode read the development token from the environment, so start
them with:

```sh
export SUBSPACE_API_TOKEN="$(python3 ~/.subspace/bin/subspace_token.py)"
```

To remove the skills, delete those two folders from each agent's skills
folder and run `claude mcp remove --scope user subspace`, `codex mcp remove
subspace`, or delete `mcp.subspace` from `opencode.json`. For Claude Desktop,
delete `mcpServers.subspace` from `claude_desktop_config.json`.

### Hosted clients

These helpers connect agents on your own computer. A hosted client such as
claude.ai reaches the API over the internet, which the API's operator must
turn on first: see [Public MCP access](../docs/mcp-public-access.md).
