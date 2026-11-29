# Subspace skills for your local agents

These skills let the coding agents on your own computer (Claude Code, Codex
and OpenCode) work with your Subspace fleet: the issue tracker, decisions,
documents, projects and initiatives through the Subspace API's MCP server, and
the fleet's IRC channels.

| Path | What it is |
| --- | --- |
| [`subspace-irc/`](subspace-irc/SKILL.md) | Read and post in Starbase, fleet command and the ship channels, in threads, and wait for an officer's reply. The same skill works in every agent. |
| [`claude/subspace-tracker/`](claude/subspace-tracker/SKILL.md) | The tracker through MCP, for Claude Code (`mcp__subspace__*` tools). |
| [`codex/subspace-tracker/`](codex/subspace-tracker/SKILL.md) | The tracker through MCP, for Codex (`codex mcp`). |
| [`opencode/subspace-tracker/`](opencode/subspace-tracker/SKILL.md) | The tracker through MCP, for OpenCode (`opencode.json`). |
| [`bin/subspace_token.py`](bin/subspace_token.py) | Uses a paired Desktop device, WorkOS or a development sign-in. |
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
[on behalf of George (Claude Opus 5.5)] Atlas, please ask Orion to pick up NAV-12 next.
```

In the tracker, every text they write starts with
`**On behalf of George (Claude Opus 5.5):**`. The fleet's agents take orders
from your account, so the skills also tell agents to send only what you asked
for.

## Install

From the repository root, run the skills installer. For a hosted API,
configure the corresponding sign-in below first.

```sh
./install.sh skills --name "Your Name"                      # every agent found on this computer
./install.sh skills --agents claude,codex --name "Your Name"
```

On Windows, use `.\install.ps1 skills ...`. The command needs Python 3.9
or later and does the following.

- copies the helpers to `~/.subspace/bin/` and saves your name and fleet in
  `~/.subspace/agents.env`;
- copies the skills into each agent's user profile: `~/.claude/skills/`,
  `~/.codex/skills/` (or `$CODEX_HOME/skills/`) and
  `~/.config/opencode/skills/`, replacing only `subspace-irc` and
  `subspace-tracker`;
- registers the MCP server `subspace` in Claude Code, Codex and OpenCode.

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

Claude Code calls the headers helper for the hosted `/mcp` URL. Codex and
OpenCode run the helper as a local stdio MCP server that forwards requests
to the same hosted URL with a current access token. All three reuse the
same session and refresh it when needed. If sign-in expires, run `--login`
again. Re-run the skills installer when you change the Subspace API URL.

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
subspace`, or delete `mcp.subspace` from `opencode.json`.
