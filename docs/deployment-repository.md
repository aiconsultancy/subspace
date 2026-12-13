# Your deployment repository

When you run Subspace for yourself or your organisation, keep everything
that is yours in one private repository of your own, and take Subspace and
Stargate as pinned releases from their public repositories. Your repository
then says exactly what you run and how, people review every change to it,
and everyone who clones it, with their coding agents, can work with your
fleet from their own machine.

Create it with the scaffold, from a checkout of this repository:

```sh
python3 deployment-repo/scaffold.py --dir ../example-deployment --name "Example Org" \
  --api-url https://api.example.com --dry-run
```

Drop `--dry-run` to create it. Leave out `--api-url` if you have no hosted
Subspace API. The address is all the repository needs: the helpers read the
API's sign-in settings from its `/config.json` and sign in the way it offers
(device pairing, WorkOS, Microsoft Entra or development sign-in).
`--workos-client-id` still pins WorkOS sign-in with that client ID. The
scaffold pins the latest Subspace and Stargate releases unless you pass
`--subspace` or `--stargate` (a release tag, or a full commit SHA on
`main`). It stops when the pinned Subspace commit has no Node.js helpers for
the agent kit, and warns when it is too old for local agents to sign in to a
hosted API; pin a later commit on `main` until a release has them. It builds
the repository beside the folder you named and moves it into place only
when it is complete, so a failure, such as a failed fetch, leaves nothing
behind and you can run it again. It runs `git init` and never commits,
pushes or creates a remote repository: you do that, for example with
`gh repo create OWNER/NAME --private --source DIR` after a first commit.

## What goes in it

| Path | What it holds |
| --- | --- |
| `pins.json` | The Subspace and Stargate releases you deploy: repository, tag pattern, release and the commit it resolved to |
| `fleet/` | The fleet's definition without secrets (a copy of the VM's `/root/fleet/fleet.json`) and the exact installer commands |
| `hosting/` | Cloud resources and deployment code: the VM, the private network, a shared IRC server, a hosted API, DNS, CI |
| `desktop/` | How your people get the desktop app, or the build settings for your own build |
| `runbooks/` | How to operate, update and recover the deployment |
| `.claude/skills/`, `.agents/skills/` | The Subspace skills for Claude Code and Codex, copied from the Subspace pin |
| `agent-kit/bin/` | The token, IRC and evidence helpers (Node.js), copied from the Subspace pin |
| `.mcp.json`, `.codex/config.toml`, `opencode.json` | The Subspace API's MCP server for Claude Code, Codex (trusted projects) and OpenCode in this repository |
| `agent-kit/agent.json` | The API address; the helpers read its sign-in settings from the API |
| `scripts/` | `update-pins.py`, `agent-kit.py` (sync, check, setup) and the kit's tests |
| `.github/workflows/agent-kit.yml` | Fails when a copied file differs from the Subspace pin |
| `.gitignore` | Keeps keys, certificates, tokens, `.env` files, Terraform state and the files the installer writes secrets to (`fleet.secrets.json`, `fleet.secrets/`, `api.env`, `enrolment-token` and the like) out |

**It never holds a secret.** Passwords, tokens, private keys, enrolment
tokens, database URLs and OAuth client secrets stay in your cloud's secret
store, a password manager or on the fleet VM, which generates its own. Write
down where each one lives, not what it is.

**It never holds Subspace's or Stargate's source.** Change them upstream,
then move a pin. The skills and helpers in the agent kit are the one
exception: exact copies, synced from the pin and checked in CI, so that
agents find them in a clone.

## Working with the fleet from your own machine

Everyone who clones the repository runs, once per computer, with Python 3
for the scripts and Node.js 22 or later for the helpers:

```sh
python3 scripts/agent-kit.py setup --name "Your Name"
node agent-kit/bin/subspace_token.mjs --config agent-kit/agent.json --login
```

`--login` opens the browser for WorkOS, and says what to do for Microsoft
Entra (an `az login` command) or device pairing (Subspace Desktop).

`setup` installs the helpers in `~/.subspace/bin/`, writes
`~/.subspace/agent.json` from `agent-kit/agent.json` and saves the name
their agents act for. It keeps an `agent.json` or a helper there that
differs from the repository's, says how it differs (`--dry-run` shows it
first) and replaces them only with `--force`, keeping a copy of each.
Claude Code then offers the `subspace` server from `.mcp.json`, and Codex
loads `.codex/config.toml` once the repository is trusted.

Inside the repository, agents act on its deployment only. The MCP
registration and the IRC skill run the repository's own helpers with its
own settings (`--config agent-kit/agent.json`), and each API keeps its own
sign-in session, so someone who works with two deployments signs in once
in each repository and neither acts on the other. The helper in
`~/.subspace/bin/` refuses to run inside a deployment repository that names
a different API. Their
agents can use the tracker and decisions and talk to the rear admiral and
captains on IRC, always marked as acting for that person (see
[the agent skills](../agent-skills/README.md)).

## Updating: bump the pins, sync, review, deploy

1. **Bump the pins.** `python3 scripts/update-pins.py --dry-run` shows the
   latest releases and links each comparison; `python3 scripts/update-pins.py`
   moves both pins, and `--subspace TAG|SHA` or `--stargate TAG|SHA` moves
   only the one named.
2. **Sync.** `python3 scripts/agent-kit.py sync` copies the skills and
   helpers at the new Subspace pin.
3. **Review.** Read the upstream changes and release notes, commit the pins
   and the synced copies together in a pull request, and let CI check them.
4. **Deploy.** From a checkout of Subspace at the pinned commit, run the
   installer as `fleet/` records it, with `--stargate-ref` set to the
   Stargate pin: dry run first, then the real run. Build images, the hosted
   API and the desktop from the same commits. To include the web app in the
   API image, build it with `--build-arg WEB=build --build-context
   web=<checkout>/subspace-web`; without them it is the API alone (see
   `hosting/README.md`). Then ask everyone to run
   `python3 scripts/agent-kit.py setup` again so their helpers match.

Pins only move forward through review, so what is deployed is always
something the repository says, and going back is reverting a commit.

A repository created before the helpers moved from Python to Node.js keeps
naming `subspace_token.py` and `subspace_irc.py`: its scripts and MCP
registrations come from the scaffold, not from the pin, so `sync` fails on a
pin without them. When you move the pin past them, copy
`scripts/agent-kit.py`, `scripts/test-agent-kit.py`, `.mcp.json`,
`.codex/config.toml` and `opencode.json` from `deployment-repo/template/` at
the new pin (with `@@API_URL@@` replaced by your API's address), change the
helper command in `AGENTS.md` to `node agent-kit/bin/subspace_irc.mjs`, then
sync and commit. Existing Python helpers can stay in place for older
configurations. `agent-kit/agent.json` keeps working as it is.

If your repository already uses Node helpers but its `agent-kit.py` lists
only the two entry scripts, update the script from the template before
syncing a pin that includes additional modules. The current script copies
all the Node modules under the pin's `agent-skills/bin/`.
