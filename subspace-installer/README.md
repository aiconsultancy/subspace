# Subspace fleet installer

A fleet is one Linux VM. Human **admirals** use **Starbase** to work out what
to build with the **rear admiral**, who coordinates the **captains** and talks
to stakeholders. Guided setup defaults to four captains. Each gets a ship
channel and, when a repository is configured, two Claude-family and two
Codex-family crew members.

The rear admiral and the captains each have their own Linux user, IRC
account and GitHub App. Each captain gets a checkout of the configured
repositories. Crew run under their captain's Linux user, inside the captain's
OpenCode server, through Stargate's crew plugin. Each crew member has one Git
worktree per repository, commits as its captain and is reached only through
its captain: crew have no IRC accounts.

Stargate routes IRC conversations to the rear admiral and captains. The
installer defaults to OpenCode V2, using CLIProxyAPI for models. Configure
the model, reasoning effort and harness per role, and the model per crew
family. Captains and default Claude crew use Claude Opus 5.6, the rear admiral
uses Claude Fable 5.2, and default Codex crew use GPT-6.2 Sol.
OpenCode automatically compacts Opus and Sol at 800,000 tokens and Fable at
750,000 tokens by default ([officer models](#officer-models)). The dashboard
shows the primary Stargate gateway, and AgentsView indexes OpenCode session
databases, including crew sessions, for local browsing and search. The
installer can run a [medical ship](#medical-ship) to flag Sentry errors and
enable [quota notices](#crew-quota) so the rear admiral can wind down crew as
a model family's budget runs low.

A fleet can use an existing IRC network or host Ergo using the pinned
[Subspace IRC Compose project](../subspace-irc/README.md). Ergo on the fleet
VM suits a trial or a single fleet; with several fleets, run one shared
server for all of them, as
[One fleet or several](../INSTALL.md#one-fleet-or-several-shared-irc)
recommends. The desktop's Channels Space and each fleet connect to IRC
independently. The optional Subspace API stores
the fleet's advertised IRC endpoint and which initiatives belong to it.

## Quick start

Most people should start with [INSTALL.md](../INSTALL.md): the root
`install.sh` (macOS, Linux) and `install.ps1` (Windows) create or connect the
VM, generate this installer's inputs with [`vm/setup.sh`](vm/setup.sh)
(`subspace-setup` on the VM), add the Subspace API, lock the VM down and
connect the desktop. The rest of this page describes the installer itself.

`subspace-setup` keeps the fleet's inputs in `/root/fleet`. One run at a time
holds root's lock `/run/subspace-setup.lock` and works on a private copy: a real
run publishes its changes there only once the installer has accepted them,
preparing everything in `/root/.fleet.setup` first and replacing nothing if
`/root/fleet` changed meanwhile, and the installer then runs on a verified copy
of what was checked. A run refused, or interrupted before it starts publishing,
leaves `/root/fleet` as it was; one interrupted while it replaces files can
leave some of its files published and some not, which the next run (run setup
again) clears up and publishes over. Setup refuses rather than overwrites when
it notices a change it did not make, but it cannot see an edit saved in the
instant before it replaces a file, so do not edit `/root/fleet` while setup
runs. To edit a file there safely at any time, use setup's own lock:

```sh
sudo subspace-setup edit              # fleet.json
sudo subspace-setup edit FILE         # another file in /root/fleet, such as fleet.secrets/NAME
```

Keep the inputs as plain files and folders; setup refuses a symbolic link
there. The one change a refused run can leave is a local demo's overlay account
(`subspace-local-network`, a system account with no home), which setup creates
before the check because the check needs it; the next run uses it.

Use a fresh Ubuntu 24.04 LTS or Debian 12 VM, on amd64 or arm64. Copy the
`subspace-installer/` directory onto the VM. Store the fleet files outside
the repository.

```sh
install -m 600 fleet.example.json ~/fleet.json
install -m 600 secrets.example.json ~/fleet.secrets.json
${EDITOR:-vi} ~/fleet.json ~/fleet.secrets.json
sudo ./install.sh --config ~/fleet.json --dry-run
sudo ./install.sh --config ~/fleet.json
sudo systemctl status subspace-fleet-gateway.service
```

The two example files are the smallest fleet that installs: a rear admiral
and one captain on a remote IRC server with certificates, so the secrets
file holds no IRC password, and every optional feature off.
[Optional settings](#optional-settings) shows the others together.

For remote IRC, register a SASL account for the rear admiral and each
captain, named as the officer: its ID, such as `atlas` and `ouzel`
([Officer names](#officer-names)). They sign in with a
certificate each, whose fingerprints the installer prints for you to bind to
the accounts ([IRC sign-in](#irc-sign-in)); with `"auth": "password"` under
`irc`, supply their passwords in `ircPasswords` instead. Crew have no IRC accounts. For standalone
IRC permissions, add trusted human SASL accounts to `irc.allowedAccounts`.
Use this mode with the bundled API and the public Stargate release. See
[Managed IRC permissions](#managed-irc-permissions) for external deployments.
The officers create the fleet's
[standard channels](#channels) (`--dry-run` lists them) by joining them, so
they need no registration; registering them with ChanServ is optional, keeps
their topic and modes when they empty, and lets the IRC operator grant access
to the appropriate accounts. Only a server that lets operators alone create
channels needs them created first. For local IRC,
[pin a revision that contains the Compose project](#local-irc-and-tls).

The installer validates JSON, installs base tooling and verified release
binaries, checks Stargate's configuration, and starts systemd services. It
then [pins each crew-hosting captain's root session](#captain-sessions) and
restarts the services that use it.
`--dry-run` requires Python 3 and validates the inputs without changing the
installed fleet. `--no-systemd` prepares units and validates configuration and
Compose without activating systemd services or writing to the Subspace API.
On a systemd host, the `--no-systemd` check needs `python3`: an install or
upgrade installs it first, so only `uninstall` and a dry run need it present.
When PID 1 is systemd, an install, upgrade or `uninstall` with `--no-systemd` is
refused before anything changes if the [Chief Engineer](#chief-engineer) is
installed or the config enables it: a running Engineer would act on the staged
files. Run without `--no-systemd`, or turn the Engineer off with a normal run
first. With the Engineer neither installed nor enabled, `--no-systemd` works as
it always has.

Dry runs install no packages. Install any prerequisites they report before
retrying. Real runs install the required packages, including Git and the system
CA bundle. Guided setup also prepares Stargate and installs its dependencies in a
private candidate before changing the fleet's inputs, ingress or API.
The check copies the IRC files it reads (`irc.caFile` and the local server's
certificate, key and API hook token) into the run's private stage. Only an
apply installs them into `/etc/subspace-fleet/irc-files/`, which the installed `fleet.json` names. With
`stargate.api` set, the selected Stargate must have its Fleet API.

### `subspace-setup` commands

The launcher takes the setup lock before opening bootstrap. These commands do
not open bootstrap and do not need that lock:

- `help`, `providers`, `status` and `stargate-token` use the launcher or
  installed services and files. Before the fleet is installed, `providers`
  runs the payload's helper under the lock.
- `lockdown confirm`, `lockdown rollback` and `lockdown status` use
  `/usr/local/sbin/subspace-lockdown` and report if lockdown has never been applied.

The host uploads into a private directory before taking the setup lock. Payload
publication, setup and the private result bundle share one lock. Even `secret`
and `token` can wait behind that locked work or a reapply, but not a slow upload.
The Chief Engineer defers reapply while setup holds the lock, including during
an installer dry run. If a payload upload was killed and left only the old tree
aside, rerun the upload to restore it before running setup.

On the workstation, `install.sh` and `install.ps1` run against one target at a
time: a second run against the same target waits for the first to finish, so an
older run cannot overwrite a newer run's saved summary or credentials. Running
the installer against one target from two different workstations at once is not
supported.

### Model provider sign-in

Select exact CLIProxyAPI model IDs. OpenCode routes the `codex` family to
the OpenAI-compatible Responses endpoint, as provider `openai-proxy`, and the
`claude` family to the Anthropic-compatible Messages endpoint, as provider
`claude-proxy`. A captain's OpenCode server defines the provider for its own
family and for each crew family it hosts. Verify the model IDs on your proxy.
Run the provider login as the proxy user on the VM.

```sh
sudo -H -u ss-fleet-proxy /opt/subspace-fleet/bin/cli-proxy-api \
  --config /etc/subspace-fleet/proxy.json --codex-device-login --no-browser
sudo -H -u ss-fleet-proxy /opt/subspace-fleet/bin/cli-proxy-api \
  --config /etc/subspace-fleet/proxy.json --codex-login --no-browser
sudo -H -u ss-fleet-proxy /opt/subspace-fleet/bin/cli-proxy-api \
  --config /etc/subspace-fleet/proxy.json --claude-login --no-browser
```

Use `--oauth-callback-port` and an SSH tunnel for a browser callback on a
remote VM. The installer leaves OAuth and model use to the operator.
Provider credentials are kept under `/var/lib/subspace-fleet/proxy/auth`. Restart
`subspace-fleet-proxy.service` if the process has not picked up the new
credentials. CLIProxyAPI uses its standard routing. The [upstream CLI flags](https://github.com/router-for-me/CLIProxyAPI/blob/v8.1.29/cmd/server/main.go)
describe the available logins.

### Officer models

Captains run `claude-opus-5-6` at reasoning effort `xhigh`, and the rear
admiral runs `claude-fable-5-2` at `high`, both through `claude-proxy`, so the
model proxy needs a Claude account (`./install.sh providers login claude`).
Crew keep their own family defaults (see [Crew and
repositories](#crew-and-repositories)).

Choose others with `subspace-setup` (or the same options on `./install.sh`):

```sh
sudo subspace-setup --captain-model gpt-6.2-sol --captain-effort high
sudo subspace-setup --rear-admiral-model claude-opus-5-6 --rear-admiral-effort max
sudo subspace-setup --captain-model '' --rear-admiral-model ''   # back to the defaults
```

- A `claude-*` model goes through the Claude family (`claude-proxy`), and any
  other through the Codex family (`openai-proxy`).
- An effort belongs to its model. A new model gets the provider's default
  effort unless the same run names one with `--captain-effort` or
  `--rear-admiral-effort`.
- Later runs keep each choice. `''` returns that role's model or effort to
  the default, even over one set in `fleet.json` by hand. If a fleet-wide
  `harness` model or effort is set there, setup moves it into the other
  role's block, so that role keeps running it, and says so. An officer's
  own `harness` still wins, and crew are not affected.
- The captains' default was `claude-opus-5-5` before. A fleet that names no
  captain model moves to the new default on its next install, and its
  captains' [saved sessions](#captain-sessions) move with their history. The
  Chief Engineer moves too unless `engineer.model` is set, whatever the
  captains run. Crew keep the models in `fleet.json`.
- Only the default model brings its effort with it. A fleet that already
  names `claude-opus-5-5` without an effort drops from `xhigh` to the
  provider's default, and one that names `claude-opus-5-6` without an effort
  rises to `xhigh`.
- To stay on Opus 5.5 as before, name both:
  `--captain-model claude-opus-5-5 --captain-effort xhigh`. If the fleet has a
  Chief Engineer, also set `engineer.model` in `fleet.json` to
  `claude-proxy/claude-opus-5-5#xhigh`.

`subspace-setup` writes these choices as `harness.captain` and
`harness.rearAdmiral` in `fleet.json`, for example
`"captain": {"family": "codex", "model": "gpt-6.2-sol", "effort": "high"}`.

The installer resolves each officer's harness in this order:

1. The role's default.
2. The fleet-wide `harness` (its `model`, `family` and `effort` apply to
   both roles).
3. The role's block.
4. The officer's own `harness`.

At any of these levels, a `model` without a `family` goes where its ID says:
`claude-*` through the Claude family and any other through Codex. A harness
written for the old all-Codex default, such as `{"model": "gpt-6.2-sol"}`,
therefore runs as it did. A model and a family that disagree are refused.
A harness that names only a family runs that family's default for the
role. With `codex` that is `gpt-5.4`. With `claude` it is the role's Claude
default, `claude-opus-5-6` or `claude-fable-5-2`, rather than
`claude-sonnet-5-5` as before.

How the effort reaches the model:

- **OpenCode.** OpenCode gives each model reasoning variants for its
  provider package, and the installer names the variant in the model
  reference, as in `claude-proxy/claude-opus-5-6#xhigh`. Claude models take
  `low`, `medium`, `high`, `xhigh` and `max`. Claude 4.6 has no `xhigh`.
  Claude 3.7 and 4.0 to 4.5, except Opus 4.5, take only `high` and `max`.
  The installer reads dated IDs by their version, so
  `claude-opus-4-20250514` counts as Claude 4.0.
  The Codex family takes `low`, `medium` and `high`. The installer also
  exposes `xhigh` for GPT-5.4 and GPT-6.2 Sol.
- **Claude Agent SDK.** An officer with `"type": "claude-sdk"` passes the
  effort to Stargate's Claude backend as `effort`.

The installer refuses an effort that the officer's harness does not offer.

For OpenCode, the installer sets the catalogue context to 1,000,000 tokens
for Claude Fable 5.2 and Claude Opus 5.5 and 5.6, and 1,050,000 for GPT-6.2 Sol.
With OpenCode's default 15% reserve, the 941,176-token input budget for Opus
and Sol yields an 800,000-token automatic compaction threshold. Fable's
882,352-token input budget yields a 750,000-token threshold.

Captains with crew can use `stargate_model({op: "inspect", target: "codex-1"})`
to read a worker's selected model and variant. To prepare an idle worker for a
review, use `stargate_model({op: "effort", target: "codex-1", variant: "high"})`
and inspect it again before dispatching. Pass the same `project` to both calls
for a non-default repository. Crew can verify their own variant with
`stargate_model({op: "get"})`. Follow the repository's review gate when it
requires a particular model or effort. These grants apply to the captain's
pinned root on new and existing fleets.

Both the dry run and the install stop if the model proxy has signed-in
accounts but none can serve an officer's or the
[Chief Engineer's](#chief-engineer) model (`engineer.model`):

- A `claude-*` model needs a Claude account.
- A `gpt-*` model needs a Codex account.

The message names the officers or the Chief Engineer and the login to run.
Before the first sign-in the dry run only lists each model and the account
type it needs. Models of other providers are not checked.

A fleet that `subspace-setup` set up before these defaults, and whose
`fleet.json` names no officer model, keeps `gpt-5.4` at the provider's
default effort. Setup says so once. To move it to the defaults, sign the
proxy in to a Claude account, then run:

```sh
sudo subspace-setup --captain-model '' --rear-admiral-model '' --dry-run
sudo subspace-setup --captain-model '' --rear-admiral-model ''
```

A hand-written `fleet.json` with no officer model takes the new defaults
on its next run.

### Crew and repositories

List repositories in order as `{"id":"project","url":"https://github.com/example/project.git"}`
objects under `repositories`. Every captain gets a checkout of each one, side
by side, in its workspace,
`/var/lib/subspace-fleet/agents/<captain-id>/workspace/<repository-id>`. A
captain's sessions start in the workspace itself, above the checkouts, so one
session reaches every repository (see [Captain sessions](#captain-sessions)),
and the first repository is its crew's default. An empty list gives each
agent an empty workspace and gives captains no crew. Repository IDs start
with a lowercase letter, `default` is reserved, and a captain with crew takes
at most nine repositories. The rear admiral gets read-only reference
checkouts under `/var/lib/subspace-fleet/references/<rear-admiral-id>/` that
the mirror service refreshes, and works in its reference checkout of the
first repository. The rear admiral can inspect them from its own Linux
account, including Git history. `subspace-setup --repositories` fills this
list from comma-separated HTTPS URLs, optionally written as `ID=URL`.
A repository without `"private": true` is cloned without credentials, so the
installer first checks that Git can read it that way. When it cannot, the dry
run and the install both stop before cloning anything and say how to go on:
install without those repositories now, and add them as private ones once the
officers have GitHub Apps ([Add private repositories later](#add-private-repositories-later)).
An installed repository is not checked again.

The rear admiral can call `refresh_origin` on the `repo_refresh` MCP server
with an installed repository ID. The tool fetches from the configured upstream
into `refs/remotes/origin/*` in the rear admiral's reference checkout. Use
`read_origin_file` with a branch and path to read the fetched version and its exact commit SHA. The checkout
branch and working files remain read-only. Private fetches use the rear
admiral's existing repository-scoped GitHub App credentials. These tools use the
Bun helper in the selected Stargate source. Use a Stargate release with
`scripts/repo-refresh.ts` for repository refresh and `scripts/officer-files.ts`
for Subspace chat uploads. Setup selects the latest tagged release by default.

For a fleet with an agent API, the installer registers `subspace_publish`
alongside the existing chat upload tool for OpenCode and Claude officers.
`prepare_file` uses the officer's own access to prepare an issue attachment,
existing upload, private outbox file, or new text. Set `preview: "teams"` for
a labelled Markdown or plain-text PNG when the fleet has its sandboxed
browser tools installed. Use `page` for subsequent pages. Stage local files in
`/var/lib/subspace-fleet/agents/<officer>/outbox`. Systemd ages active and
retired officers' generated exports after 30 days.
File preparation under the service sandbox needs Stargate v0.49.0 or a
compatible release declaring `sandboxFiles: 1`.

Officers with a configured GitHub App and GitHub repository use
`subspace-github-officer check --repo PROJECT` to confirm repository access.
The installer selects the shared Stargate tool and its local App adapter.
Claude SDK captains use the `operate` tool on `github_officer`. Their built-in
Bash access remains governed by the harness settings.
Use `--help` for signed commits, PR status and edits, and other authorised
operations. With a compatible Stargate version, a captain can use `pr-close`
with `--pr` and `--expected-head`. In `github_officer.operate`, pass the
`pr` and `expected-head` fields. Stargate checks that the PR is unmerged,
was opened by the captain's App and has the expected head SHA.
If the fleet enables direct squash merging for the captain
checkout, pass the full reviewed SHA with `merge --expected-head`.


A repository also takes an optional one-line `description` and `tracker`,
free text that names where its work is tracked, for example
`"tracker": "Example issues at https://tracker.example.com/project"`. Both
appear in each captain's [workspace instructions](#workspace-instructions),
so a fleet whose repositories use more than one tracker can say which is
which. A repository without a `tracker` uses the fleet's Subspace tracker
when `api` is set; otherwise its instructions say the tracker is not
recorded. Unlike the URL and visibility, both may change at any time.

Set fleet-wide `crew.claude` and `crew.codex` defaults, or override either
under a captain's `crew`. Each family takes a `count` from 0 to 10 and a
`model`. `subspace-setup` writes the fleet-wide ones from `--crew-claude`,
`--crew-codex`, `--crew-claude-model` and `--crew-codex-model`, and keeps a
model set in `fleet.json` by hand when no option names one. New guided
installs write Claude Opus 5.6 and GPT-6.2 Sol into `fleet.json`. A fleet
definition that omits those fields uses the legacy Claude Sonnet 5.5 and
GPT-5.4 fallback. To select the new defaults on an existing fleet, pass
`--crew-claude-model '' --crew-codex-model ''`. Crew run inside their
captain's OpenCode server, as the captain's Linux user, through Stargate's
crew plugin:

- Each crew member has one permanent worktree per repository, under
  `/var/lib/subspace-fleet/agents/<captain-id>/worktrees/<crew-id>/<repository-id>`.
  Each worktree belongs to the captain's checkout of that repository and
  starts on the branch `crew/<fleet-slug>-<captain-id>-<crew-id>`.
- Every crew member has a name of its own, set in the captain's `crewNames`
  map by slot (`claude-1`, `claude-2`, `codex-1`, ...), for example
  `"crewNames": {"claude-1": "Rigel", "codex-1": "Mira"}`. Stargate's crew
  plugin derives the crew ID from the name (`rigel`), and the captain
  addresses the crew member by that ID. See [Crew names](#crew-names).
- Claude-family crew use `crew.claude.model` through `claude-proxy`, and
  Codex-family crew use `crew.codex.model` through `openai-proxy`, both
  served by CLIProxyAPI. The default is two of each.
- Crew have no Linux user, IRC account, GitHub App, cloud credentials or
  OpenCode engine of their own. Their captain delegates to them and receives
  their hand-backs through Stargate's `stargate_crew` tool, with
  `stargate_mail` and `stargate_dm` for messages.
- A captain's crew roster and first repository are fixed once its
  [session is pinned](#captain-sessions), because Stargate keeps crew
  identities and worktrees permanent and names the first repository's
  checkout as the crew's default, wherever the captain's session works. The
  installer refuses a later change,
  including crew counts of 0 or an empty repository list. Restore the
  recorded roster, or give a new roster to a new captain. Adding
  repositories after the first is allowed. A changed crew model applies to
  crew sessions created afterwards.

Public checkouts and crew worktrees share a read-only Git object cache.
The installer refreshes its refs before creating a worktree and preserves
existing branches and work in progress. Backing objects are retained because
active or retired worktrees may still refer to them.

For a private GitHub repository, set `"private": true` and use an HTTPS
GitHub URL. Give the rear admiral and every captain a distinct GitHub App
installed on that repository with at least Contents read access. Crew use
their captain's. The installer mints a repository-scoped read token for
bootstrap and keeps private objects in the captain's own checkouts, which its
crew's worktrees share. Use a new repository ID when its URL or visibility
changes.

The `opencode` harness uses `permissions`. Select `claude-sdk` with
`family: "claude"` in a rear-admiral or captain harness to use the Claude
Agent SDK. Its `allowedTools` defaults to an empty list. Each SDK agent runs
its own Stargate process as its Linux user. Stargate's crew plugin runs
inside an OpenCode server, so a `claude-sdk` captain cannot host crew: set
its crew counts to 0. Crew take no harness `type`, so Claude Agent SDK crew
are refused. The primary dashboard shows registrations in the rear admiral's
gateway. The pinned revision has a Codex SDK adapter. The OpenAI Agents SDK
(`openai-sdk`) is currently unavailable.

### Human-controlled ships

With repositories, guided setup offers a human-controlled ship in every
theme. The default is **no**. If you say yes, give the number of crew
(1 to 20) and their names. Setup creates a liaison captain. You can also
name the captain explicitly.

```sh
sudo subspace-setup --human-crew 'Liaison=Pilot,Nova'
```

The list sets this ship's count independently of ordinary ships. With
up to ten names, new ships use Codex slots. With 11 to 20 names the last
ten use Codex slots and the first names use Claude slots, in the usual
Claude-first slot order. Fleet models apply. Later runs keep the roster
and control mode without repeating the option. To opt in an existing
ship, supply all its current names in installed slot order. Setup keeps
the existing models, slots and IDs. Use `rename-officers` for name changes.

In a hand-maintained manifest set `humanControlled` on the captain.

```json
{
  "id": "liaison",
  "name": "Liaison",
  "humanControlled": true,
  "crew": {"claude": {"count": 0}, "codex": {"count": 2}},
  "crewNames": {"codex-1": "Pilot", "codex-2": "Nova"}
}
```

Every enabled slot needs a name. All slots are human-controlled. An
explicit `shared` slot is rejected. The installer checks the Stargate
revision supports human control before applying. If your selected release
does not yet support it, pass `--stargate-ref <full commit SHA>` for a
compatible revision. Operators retain access to all sessions.

OpenCode creates crew sessions on demand. Before the first attach or
selection, use the liaison's `stargate_crew` tool once per project with
`{"op":"ensure","project":"project-key"}`. Omit `project` for the default
checkout. This provisions the sessions without a prompt or a reporting
turn. Select the named session in OpenCode to direct its work.

The captain only observes existing evidence and relays
authorised messages. It keeps one briefing during normal turns when status
is enabled. It never dispatches, takes over sessions or starts reporting
turns. The liaison has read-only workspace and GitHub tools. Neither
captain tool mode nor extra permissions grant it edits, dispatch, timers,
model changes or publication. It can submit signed briefing updates when
enabled. Crew sessions keep the coding profile. Leave publication with
the operator through an existing authorised route.

For a custom permission list, an initial deny-all followed by exceptions
sets the default. The liaison keeps its fixed tools. Use a specific deny
to restrict one of them. File rules keep their order and credential files
stay protected. Read and mail prompts stay interactive. Other approval
prompts become denials, so they cannot enable writes.

To restore the previous captain policy, set `humanControlled` to `false`
in that captain's entry under `crewOverrides` in the saved `answers.json`
(or on the captain in a hand-maintained manifest), then dry-run and
reapply. Keep counts, names, IDs and any existing `crewScheduling`.
This retains the installed sessions.

### Human-directed crew

To reserve crew for operator requests, add `crewScheduling` to a captain
in a hand-maintained `fleet.json`. Use the same slot keys as `crewNames`.
Guided setup and `rename-officers` preserve this setting for existing
captains. Leaving `humanControlled` off keeps the scheduling rules below,
even when every slot is reserved.
For example, this captain has one reserved member and one shared member.

```json
{
  "id": "ouzel",
  "name": "Ouzel",
  "crew": {"claude": {"count": 1}, "codex": {"count": 1}},
  "crewNames": {"claude-1": "Pilot", "codex-1": "Nova"},
  "crewScheduling": {"claude-1": "human", "codex-1": "shared"}
}
```

Omitted slots stay shared. Automatic assignments use shared members.
Set every enabled slot to `human` to exclude the captain from automatic
offers too. Ask the captain to dispatch a specific member for a human
request. Scheduling leaves all operator access and publication rules intact.

Use a Stargate revision supporting both member scheduling and
`agentDispatch.humanDirectedCaptains`. The installer checks both before
applying the configuration. At least one repository is required.
For OpenCode pairing, update the API to accept `crewIds` alongside `crew`
before refreshing the service catalogue. Each opted-in captain publishes
all member IDs in the same order as their display names.

Run a dry run, apply the configuration and verify the shared capacity and
existing sessions. To restore the original behaviour, remove
`crewScheduling` and reapply before reverting Stargate. Leave the slot
names and IDs in place to keep workspaces and session history.

### Crew names

Every crew member has a name of its own. In Movies, `subspace-setup`
automatically names new runner slots by model family, for example
`Claude-Runner-1` and `Codex-Runner-1`. The numbers are unique within each
family across the fleet. Business generates names such as `Claude-Engineer-1`
and `Codex-Engineer-1` by the same rule. Choose with `--universe movies`,
`--universe business` or the prompt during a new interactive install.

In Space, `subspace-setup` asks for new crew names. Every universe accepts
`--crew-names`, one list per captain in slot order, Claude-family crew first,
then Codex-family:

```sh
sudo subspace-setup --crew-names 'Ouzel=Rigel,Deneb,Mira,Sirius;Vireo=Avocet,Castor,Pollux,Spica'
```

Setup keeps the names in `fleet.json` as each captain's `crewNames`, keyed by
slot. The fleet installer requires a name for every slot of a new captain
in a `fleet.json` with plain officer names.

Later runs keep the names, and take the same `--crew-names` again.
`--crew-names` that would give an installed crew member another ID is
refused before setup saves anything (see below). A captain taken out of
`--captains` takes its crew's names along, and fewer crew per captain pass
only the remaining slots' names to `fleet.json`.

- **Rules.** ASCII letters, digits, spaces, hyphens and underscores,
  shortening to a crew ID of at most 32 characters. A name is unique in the
  fleet, across every ship, compared without case, and is never an officer's
  ID, account or name. It is the names that are compared: a crew member's ID
  need only be unique in its captain's crew, so every ship may have a
  `claude-1`, as a fleet whose crew were named after installation has (see
  below). Within a captain's crew a name is also no other member's ID, as
  Stargate requires. The fleet installer enforces them for any
  `fleet.json`, and setup checks them before it writes anything. Crew have
  no records in the Subspace API, so the API does not check them: a captain
  records a crew member's work with `relayedCrew: {"name", "model"}`, where
  the name is the one given here, as the captain's instructions say.
- **The model stays visible beside the name.** The crew member's Stargate
  role says its family and slot ("Implementation and review (Claude-family
  crew slot claude-1)"), which the Fleet API returns with its model; the
  captain's instructions list each one as name, ID, family, slot and model;
  and `--dry-run` prints each captain's crew as `Rigel (Claude 1,
  claude-sonnet-5-5)`, adding `ID claude-1` for a crew member that keeps
  another ID under its name.
- **Installed fleets keep their crew.** A slot without a name of its own is
  called after its slot, `Claude 1`, on every ship, as in fleets installed
  before crew names; such names may repeat across ships. Stargate keeps a
  crew member's sessions, worktrees, branch and queued tasks under its ID,
  which it derives from the name, and refuses a changed ID once the crew has
  state, so the installer never changes an installed crew member's name.
- **Naming the crew of an installed fleet** needs Stargate's help. Its crew
  plugin requires a crew member's name to match its ID ("Agent IDs must
  match assigned names", `src/coordination/crew/team.ts`), so `Claude 1`
  can be named only `Claude 1`. Once a Stargate release drops that rule,
  `sudo subspace-setup rename-officers --crew-names 'Ouzel=Rigel,...'`
  keeps each crew member's ID (`crewIds`) and gives it the new name, so its
  sessions, worktrees and queued tasks stay. With today's Stargate it stops,
  saying so, and changes nothing. Later runs of setup take the same names
  again.

### Captain sessions

Stargate's crew plugin gives captain authority to one root OpenCode session.
For each captain with crew, the installer renders the plugin's configuration
into the captain's OpenCode profile: the team, with one native agent per crew
member, the worktrees for each repository, a private state directory under
the captain's home and the pinned Mesij command, `/opt/subspace-fleet/bin/mesij`.
After the services start, it creates the captain's root session through the
engine's authenticated loopback API, with the `build` agent, the captain's
workspace and the captain's permissions. Creating a session starts no model
turn. The session ID goes into both the gateway's `backend.sessionID` and the
plugin's `captainSessionID`, and the installer restarts the services to load
the plugin. The plugin's `captainDirectory` is the workspace and its default
project is the checkout of the first repository: the layout Stargate's own
guide uses, a captain directory outside every crew worktree beside a separate
project checkout.

The record lives in `/etc/subspace-fleet/sessions/<captain-id>.json`, owned
by root with mode `0600`. The installer first reserves the ID in
`<captain-id>.pending.json` beside it, before it creates the session, so an
interrupted run retries the same ID instead of creating a second root. Later
runs check the session's identity, agent, directory and permissions, and
never replace a missing root. When you change the captain's policy, the
installer updates the session's permissions on the running engine before it
restarts the gateway with the new policy.

The rear admiral and the OpenCode captains share one gateway. It serves a
captain with crew only once a render has put that captain's pin into both
its engine and gateway configuration. The installer then writes
`<captain-id>.ready` beside the record, and the gateway unit starts only
while the marker of every captain it serves exists. Until then the gateway
serves the rest of the fleet. If commissioning fails for a captain, the
installer names the captain, still restarts the services for the captains it
did pin, and exits with an error. The gateway keeps running without the
captain that failed.

A changed officer model or effort reaches a pinned root, too. The installer
switches the root's model, as Stargate's captain model tool does, and the
root's next turn uses the new model with its history intact. If OpenCode
refuses the switch, the installer says so and the root keeps its model. The
next run tries again.

If commissioning fails before a session is confirmed, fix the cause, such as
the engine or the model proxy, and run the installer again. It retries the
reserved ID. Until the session exists you can still change the first
repository. If a confirmed root is missing from the engine, the installer
stops for that captain. Restore
`/var/lib/subspace-fleet/sessions/<captain-id>/opencode.db` from a backup, or
retire the captain and give its crew to a new captain ID.

**Where sessions start.** A captain's sessions start in its workspace,
`/var/lib/subspace-fleet/agents/<captain-id>/workspace`, above its
checkouts, with or without crew. Its optional `sessionRoot` chooses:
`"workspace"`, the default, or `"repository"`, its checkout of the first
repository, where installers before this one started every captain. The
rear admiral takes no `sessionRoot`: it works in its reference checkout of
the first repository, and its root is pinned only for
[agent dispatch](#agent-dispatch) or its own
[Slack bot](#slack-for-officers). `--dry-run` prints where each captain's
sessions will start, and where the rear admiral's root is or will be pinned,
and says when a pinned or installed root differs from the default or the
setting. The installer records each captain's root in
`/etc/subspace-fleet/session-roots.json`.

**Upgrading a running fleet never moves a session.**

- A captain pinned in its first repository stays there, and each run says
  so until you set its `sessionRoot` to `"repository"`. Setting it to
  `"workspace"` is refused: the pinned directory is named by Stargate's crew
  state and by the gateway's records for that captain, and Stargate refuses
  a changed captain directory once its crew state exists. To work from the
  workspace, give the crew to a new captain ID, whose session is created
  there.
- A captain without a pinned session keeps the root it was installed with;
  one whose checkout of the first repository already exists started there.
  To move it, set its `sessionRoot` to `"workspace"`: its conversations then
  start new sessions in the workspace, and earlier sessions stay in its
  history. `--dry-run` shows the move first.
- A new captain starts in its workspace.

**What changes with a workspace root.** The workspace is not a Git
repository. OpenCode 2.3.2, the pinned release, gives such a directory a
project of its own, keyed by its path (checked in its source), and:

- takes no snapshots there, so the root session cannot restore files
  through OpenCode's snapshots; each checkout's Git history is the record;
- reads `AGENTS.md` from the workspace and the directories above it, up to
  the captain's home, and `.opencode/`, `opencode.json` and `.claude/` from
  the workspace and every directory above it, never from the repositories
  below. The root session therefore no longer loads the first repository's
  own `AGENTS.md` or `.opencode/` automatically: the
  [workspace instructions](#workspace-instructions) name each repository's
  instructions instead, and crew sessions, in their worktrees, still load
  their repository's;
- treats every checkout as inside the session's directory, so a captain
  without crew can work in all of its repositories under its permissions,
  not only the first, and runs commands in a checkout by setting the shell
  tool's working directory.

The installer's engine configuration, with the crew plugin, crew agents,
providers, MCP server and permissions, is the file `OPENCODE_CONFIG` names,
`/etc/subspace-fleet/opencode-<captain-id>.json`, and the role instructions
and skills are under `~/.config/opencode/`, so none of it depends on where a
session starts. Stargate's crew plugin needs no Git repository for the
captain's directory: it checks only that the directory exists and lies
outside every crew worktree, and runs Git in the project checkouts and
worktrees. Its shared working agreement, `WAYS_OF_WORKING.md`, is read from
the captain's directory, so it now belongs in the workspace rather than in a
checkout. Stargate's Fleet API reports a ship's repository from its crew's
default project; for a captain without crew, which has none, it reports no
repository.

### Workspace instructions

Every install and upgrade writes two files into each captain's workspace,
beside its checkouts and never inside one:

- `AGENTS.md`, which OpenCode loads for every session in the workspace and,
  because it reads `AGENTS.md` up to the captain's home, for a session in one
  of its checkouts too, such as a root pinned in the first repository. It
  says who the captain is and who its rear admiral is; lists each
  repository with its ID, `description`, remote, tracker (see
  [Crew and repositories](#crew-and-repositories)), where its own
  instructions are and, for a captain with crew, where its crew's worktrees
  are; lists the fleet's [channels](#channels) and, for a captain with its
  own [Slack bot](#slack-for-officers), that Slack is another way in; and
  says that work in a repository follows that repository's own `AGENTS.md`,
  rules and tracker. The role instructions, with the Slack section that
  explains Slack requests, stay in `~/.config/opencode/AGENTS.md`, which
  OpenCode loads as well, so the workspace file adds to them and replaces
  nothing.
- `CLAUDE.md`, which imports it (`@AGENTS.md`) for Claude Code. OpenCode
  reads a `CLAUDE.md` only where a directory has no `AGENTS.md`, so it
  ignores this one. Stargate's Claude backend loads neither file by default,
  so a `claude-sdk` captain does not see them.

The text comes from [`lib/roles/captain/WORKSPACE.md`](lib/roles/captain/WORKSPACE.md);
edit it and re-run the installer to change every captain's file. Both files
start with a comment that marks them as generated, and the installer writes
them as the captain's Linux user, mode `0600`, rewriting them only when they
change.

To add your own guidance for one captain, write it between the two operator
notes markers at the end of its `AGENTS.md`, as the captain's user, for
example `sudo -e -u ss-ouzel /var/lib/subspace-fleet/agents/ouzel/workspace/AGENTS.md`.
Everything between the markers survives regeneration; anything else in the
file is replaced. The captain can add notes there too. If the installer finds
an `AGENTS.md` or `CLAUDE.md` it did not write, it keeps that text in the
operator notes. If a file is not a regular UTF-8 file the captain can read,
such as a symbolic link, it leaves both files unchanged and says so.

### Instructions, permissions and toolchains

The installer gives captains, their crew and the rear admiral document-file
guidance and access to the Subspace tools by default. They can read Word
(DOCX), Excel (XLSX) and PDFs with a text layer through
`subspace_read_text_page`. They can attach an existing Subspace chat upload
to an issue they can edit through `subspace_attach_chat_upload`. This copies
the original bytes. The local API image includes the PDF reader. A hosted
API must advertise the corresponding tools. See the [API guide](../subspace-api/README.md#reading-long-text-through-mcp).

When a person attaches a file and addresses an officer in the same IRC
message, the desktop shows a `UPL-…` reference. With the hosted Subspace
bridge, Stargate reads supported attachments as that officer. If the
session cannot take the attachment, the reference stays in the request.
The officer and its crew can use `subspace_read_chat_upload` when advertised,
or the authenticated `/api/v1/chat/uploads/<reference>/content` route. Pass
the reference in crew assignments. Active members of the organisation can
read the same file for 30 days.

The installer renders role-specific OpenCode `AGENTS.md` and
`skills/fleet-*/SKILL.md` under the rear admiral's and each captain's
`~/.config/opencode/` using the fleet name, agent name and assigned channel.
A captain with crew also gets the `fleet-crew` skill, and each crew member's
own instructions become its native agent's system prompt in the captain's
OpenCode profile. Captains assign work and receive hand-backs through
`stargate_crew` and its mail and DM tools. Crew work in their worktrees and
report to their captain, never in a ship channel. Edit the templates in
`lib/roles/` and re-run the installer to customise them. Claude SDK agents
receive the same role guidance and skill procedure in their system prompt.

Captains and crew get the same [tool and test service guide](lib/roles/captain/TOOLS.md)
in their existing skills, including solo captains. Its
[standalone OpenCode procedure](lib/roles/captain/TOOLS.md#fresh-independent-reviews)
shows how an authorised launcher can start a fresh read-only reviewer per
model using the fleet proxy, verify the session and hand back evidence.
The repository decides which reviews count. The guide also covers discovery, scoped
tools, temporary services and escalation. It grants no permissions. For a
recurring need, add the approved tools to [toolchains](#toolchains) and the
native packages to `systemPackages`. For example, a fleet building and capturing
the Linux desktop on Ubuntu can include the following alongside its other
packages and keep [the screenshot tools](#screenshots) enabled.

```json
"systemPackages": [
  "gcc", "g++", "clang", "libfontconfig-dev", "libwayland-dev",
  "libxkbcommon-x11-dev", "libx11-xcb-dev", "libssl-dev", "libzstd-dev",
  "libvulkan-dev", "pkg-config", "mesa-vulkan-drivers"
]
```

With the Subspace tracker, the role guidance has captains add or update one
evidence entry per pull request on its issue before moving the issue to Done:
the review cards the pull request embeds, its URL, head commit and checks, or
a note of the checks when nothing is visual. They use the
`subspace_add_issue_evidence` and `subspace_update_issue_evidence` MCP tools
with staged `UPL-…` files, following the `subspace-tracker` skill's Evidence
section, and the rear admiral checks the entries before accepting an issue as
finished. Crew list their evidence files in their hand-back.

The default OpenCode policy grants read, glob, grep, skills and Git inspection.
A captain with crew can also read its crew's worktrees,
`/var/lib/subspace-fleet/agents/<captain-id>/worktrees/`, with OpenCode's
read tools and as its shell's working directory. What else a captain may do
depends on `captainTools`.

**Standard captains** (`captainTools: "standard"`) can edit their checkouts,
stage and commit locally, and run common build and test commands. For a
captain without crew, external paths, publication and other shell commands
require an explicit grant. A captain with crew can reach them through its
crew (see below). Build and test commands can execute code from the project,
so use trusted repositories.

A standard captain's edit, write and patch tools are refused in its crew's
worktrees, which it only reads. Its shell is not: OpenCode 2.3.2 checks a
shell command's working directory, and a `cd` in it, against the same
`external_directory` rule as the read tools, and its shell rules match the
command's text, which names no directory. So the policy cannot let the
captain read a crew worktree without also letting its allowed commands,
`git add` and `git commit` among them, run there when it works in one. The
crew who work in those worktrees share its Linux user anyway (see below).

**Delegate captains** (`captainTools: "delegate"`) plan, review and open pull
requests with the officer tool’s `pr-create` operation and their GitHub App. Their crew
edit, test, commit and push. A delegate captain has no edit, write or patch
tool, may work in any directory, and has an open shell with writes refused:
any command runs, chained, piped or in a subshell, except

- the Git commands that change a checkout or publish it: `push`, `commit`,
  `merge`, `merge-file`, `mergetool`, `rebase`, `cherry-pick`, `revert`,
  `am`, `pull`, `reset`, `add`, `stage`, `rm`, `mv`, `restore`, `checkout`,
  `switch`, `clean`, `apply`, `bisect`, `init`, `update-ref`,
  `update-index`, `read-tree`, `checkout-index`, `replace`,
  `filter-branch`, `filter-repo` and `fast-import`;
- `branch`, `tag`, `stash`, `notes`, `worktree`, `submodule`,
  `sparse-checkout`, `config` and `remote`, but for their listing forms
  (`DELEGATE_GIT_READS` and `DELEGATE_GIT_LIST_MODES` in
  [`lib/roles.py`](lib/roles.py)): `git branch` alone or with `-v`, `-vv`,
  `-a` or `-r` (the last two with formatting options such as `--sort`), and
  any branch or tag listing with `--list`, `-l`, `--contains`, `--merged`,
  `--no-merged`, `--points-at` or `--show-current`; `git config` with
  `--get`, `--get-all`, `--get-regexp`, `--list` or `-l` after options such
  as `--local`, `--global` or `--file F`, and `git config get` or `list`;
  `git remote`, `git remote -v`, `git remote show` and `get-url`;
  `git stash list` and `show`, `git worktree list`, `git notes list` and
  `show`, `git submodule` and `status`, and `git sparse-checkout list`. A
  listing option that deletes, renames, copies or sets an upstream
  (`git branch -r -d`, `-rd`, `-a -m`, `-u`) is refused again, and so is a
  name after `git branch -v`, which creates that branch;
- `fleet-job push`, which runs `git push` for its caller, as the command,
  its script `fleet_job.py` or its module `fleet_job`, after anything before
  it; `fleet-job run` and `status` still run, but a `fleet-job run` whose
  command line contains a refused Git command is refused like that command;
- the in-place editors `sed -i` and `perl -i`.

Each Git rule covers `git` itself, Git's global options before the
subcommand (`git -C project push`) and anything before `git`
(`GIT_TERMINAL_PROMPT=0 git push`, `env git push`, `xargs git rm`,
`/usr/bin/git push`), and any Git command with more than one space after
`git` is refused. `git fetch`, `git log`, `git diff`, builds, tests and
everything else run.

**This is a working agreement, not a security boundary.** OpenCode 2.3.2
checks each command of a command line separately, by the command's text, and
the last matching rule decides. Text cannot tell every write from a read:

- Still allowed: a redirect (`echo … > file`), `tee`, `cp`, `mv`, `rm`, a
  script or build that writes, an interpreter (`python3 -c …`,
  `bash -c 'git push'`) and a Git alias.
- Refused although it only reads: a command in which one of those Git words
  follows `git` and its options as a bare word, such as
  `git -C project log --grep stash` (quote the word, or set the shell's
  working directory instead of using `-C`), an argument, such as a pull
  request title or a search pattern, that contains `git push` or the like
  (quoted, or as the end of a longer word), and a branch listing
  with other options but none of the listing ones above, such as
  `git branch --sort=-committerdate` (add `--list`).

The captain's instructions state the agreement, and its crew can do all of
it anyway (see below), so protect the branches that matter on the server. A
captain without crew has no one to delegate to, so in a delegate fleet it
keeps the standard policy, and the dry run names it. The `fleet-captain`
skill and a delegate captain's instructions follow `captainTools`, whatever
`harness.permissions` says.

**New fleets delegate.** `subspace-setup` gives a new fleet `delegate`, the
default of its question and of an unattended run, and writes it to
`fleet.json`; [`fleet.example.json`](fleet.example.json) has it too. Choose
with `--captain-tools standard` or `--captain-tools delegate` on the host
installer or `subspace-setup`; reruns keep the choice. In a hand-written
fleet file, use `captainTools`.

**Existing fleets keep theirs.** A fleet file without `captainTools` means
`standard`. That is how a fleet installed before `captainTools` existed is
read, so an upgrade leaves its captains coding as they were installed to,
perhaps part-way through work, rather than taking their edits and commits
away unannounced; `--captain-tools delegate` moves it. Setup sets no default
on a VM it already has answers or inputs for, or whose fleet the fleet
installer set up alone.

`--dry-run` says which captains delegate, and compares each OpenCode
officer's tool policy with the one installed in its engine configuration
(`/etc/subspace-fleet/opencode-<id>.json`): it lists the rules the run adds
(`+`) and removes (`-`) in policy order, since the last matching rule wins,
or says the policy is unchanged or new. Run it as root to read the installed
policies. `subspace-setup --dry-run` gives the installer the API settings a
real run will write, from `api.env` as the run will leave it (development
sign-in and the agent listener), the saved initiative and stand-ins for the
tokens, so the comparison includes the API's tools. The installer applies a changed policy to a pinned root session too
([Captain sessions](#captain-sessions)).

Officers ask clarifying questions in a plain-text reply to the original
conversation. If a choice requires human approval and the tracker is
available, the officer presents a proposed decision and its reference and
version. The OpenCode starter policy denies the native `question` tool.
An upgrade applies the new policy to pinned roots and new sessions. Older
unpinned sessions may retain the permissions they were created with.

To extend the starter policy, list rules in `harness.extraPermissions`: for
the whole fleet, in `harness.captain` or `harness.rearAdmiral` for one role,
or in an officer's own `harness`. The installer appends them in that order
after the policy, so they win; for example
`{"action": "shell", "resource": "kubectl get *", "effect": "allow"}` lets
standard captains and the rear admiral run read-only `kubectl get`, and a
`deny` takes a starter rule away. To replace the starter policy instead,
supply an ordered `harness.permissions` array across the fleet or for the
rear admiral or a single captain; `extraPermissions` still extends it. Rules
use `action`, `resource` and `effect` (`allow`, `deny` or `ask`), the last
matching rule wins, so put narrower rules after broader ones. See
[OpenCode permissions](https://opencode.ai/docs/permissions/). Neither key
applies to a Claude Agent SDK officer, which uses `allowedTools`. A captain
with crew also gets `stargate_crew`, `stargate_mail` and `stargate_history`,
and `stargate_model` for `get`, on its pinned session.

Crew take no `permissions`. Stargate creates each crew session with its
crew `coding` profile and curated tool access: reading, searching, skills,
web fetch and search, edits, shell, browser and code execution, sub-agents
and the Stargate crew tools, with reads of `*.env`, `*.env.*`, `*.key` and
`*.pem` files denied. That profile also allows paths outside the worktree.
It is broader than the captain's starter policy, and tool rules are not an
operating-system boundary in either case.

**An ordinary captain with crew effectively has the crew profile's tools.** It directs
crew that run shell commands, edit files and use paths outside their
worktrees, so its own `harness.permissions` do not limit what it can get
done. Crew can also read the captain's engine credentials, such as its
OpenCode server password and the model proxy key. The
[protected-branch check](#github-apps-per-fleet-member) below is a
client-side Git `pre-push` hook, which a crew shell can skip with
`git push --no-verify`. Protect the branches that matter on the server, with
GitHub rulesets or branch protection on every configured repository.

**Crew share their captain's Linux user.** A crew member can read and change
whatever its captain can: the captain's checkouts and every crew worktree,
its GitHub App key and token helper, its cloud credentials and its OpenCode
session database. Treat a captain and its crew as one trust boundary, give
them the same repositories and credentials only, and keep secrets you would
not give the captain out of its home. The separation that matters for
security is unchanged: each captain and the rear admiral still has its own
Linux user, home (mode `0700`), credential files (mode `0600`), OpenCode
server password and firewall identity, so a captain and its crew cannot read
the rear admiral's or another captain's files, and the agents still cannot
reach operator services or the cloud metadata service.

The base tools include Git, Bun, a C/C++ build toolchain, system Python with
virtual environments, and the [screenshot tools](#screenshots). Mise installs
Node 24 by default; the [toolchains](#toolchains) the repositories need come
on top.

### Live mockup previews

Ask a captain in its ship conversation to make a mockup and show it. The
captain or its crew builds a static site in the captain's staging directory.
The captain uses its `fleet-mockup` skill and the `stargate_serve` MCP server
to publish a copy and reply with the browser link. The same name updates
the same URL. Each publication lasts seven days and can be withdrawn early.

The fleet's web server serves them on `127.0.0.1:8090` by default. It adds the port to
`./install.sh tunnel --target example-fleet --background`. Open loopback links
on the workstation running that tunnel. Restart an existing tunnel after an
upgrade to pick up the new forward. On a fleet installed directly on the VM,
forward its preview port over your authorised SSH connection.

For links that work across an authorised team, ask the operator which private
hostname and which client addresses may open previews. Declare a `previews`
[operator site](#operator-sites) for that hostname: the fleet's web server then
serves the published previews on the VM's private address itself. Pass
`--preview-url https://previews.example.com` so captains' links use it. Use
`--preview-url http://previews.example.com:8088` only for a TCP forward to the
loopback port that the private network itself protects, such as an SSH or
overlay forward, and `--preview-url tunnel` to switch back to the SSH default.

On an existing Headscale network, point the chosen hostname at the fleet VM's
tailnet address using [Headscale DNS](https://headscale.net/stable/ref/dns/)
or the team's private DNS resolver, and use that address in the site. Check
the effective [Headscale policy](https://headscale.net/stable/ref/policy/) for
the site's port, including existing rules. Allow all users on the tailnet for
fleet-wide sharing or only the chosen group. If the installer manages the VM
firewall, add the site's port to the `--allow-port` list in your setup
command, keeping any existing entries. This opens the port to private source
ranges; the site's `allow` list then limits who it answers.
Confirm that a second authorised tailnet device can resolve the hostname and
open a published link. For a restricted group, also check that a tailnet
device outside the group cannot open it. The operator or installing agent sets
up DNS, the site and the network policy as part of the agreed plan.

Both features are on by default. `--no-mockup-previews` withdraws the preview
service, tool and fleet skill on reruns. It keeps staged and published
files on disk. `--no-impeccable` removes the installer-managed Impeccable skill
from captains while allowing mockup previews. Re-enable with
`--mockup-previews` or `--impeccable`. The installer pins the Caddy binary and the
upstream Impeccable skill and engine. Fleet-managed Impeccable uses the design
skill without automatic hooks. OpenCode keeps an existing operator-provided skill.

For hand-written `fleet.json`, use `"mockupPreviews": {"enabled": false}` and
`"impeccable": false`. `mockupPreviews.port` overrides the default loopback
port and `mockupPreviews.url` sets a private HTTP or HTTPS origin. The preview
service requires a Stargate revision with the mockup publishing contract.
An explicit HTTP origin requires the additional `mockupPreviewsHttp` capability.
If the default release lacks it, pass `--stargate-ref` with a compatible
revision, such as `dd89f0b67211482cc9243fbac4691453fc532671`.
Use `--no-mockup-previews` when keeping an older, incompatible Stargate pin.


#### Cloudflare Access previews

Run the following from the workstation. Start without `--apply` to check the
Cloudflare account, zone, hostname and Access configuration. Choose a dedicated
hostname and Worker. Use a reusable Access Allow policy for the intended
audience and the corresponding identity provider. Use `--email-domain example.com`
in place of `--policy-id` to have the installer create a reusable policy.
Pass `--workers-token-file` when using a separate token for Workers and routes.

```bash
./install.sh preview-cloudflare \
  --account-id "$CLOUDFLARE_ACCOUNT_ID" --zone-id "$CLOUDFLARE_ZONE_ID" \
  --hostname previews.example.com --worker example-fleet-previews \
  --identity-provider-id "$ACCESS_IDP_ID" --policy-id "$ACCESS_POLICY_ID" \
  --api-token-file "$CLOUDFLARE_TOKEN_FILE" --apply
```

The workstation token needs Zone Read, DNS Read, Workers Routes Write,
Workers Scripts Write, Access applications and policies Write, and Access
identity provider Read in the selected account and zone. The command creates
or checks the Access application before binding the Worker to its hostname.
For a planned cutover from a DNS-only A record, pass
`--replace-dns-only-address` with that record's current address and grant the
workstation token DNS Write. Confirm the origin redirects a signed-out
browser to Access before installing the publisher.

After provisioning, the command prints the non-secret publisher settings.
Combine them with an `apiToken` field for a Workers Scripts Write credential
in a mode-0600 JSON file. Scope the credential to the preview Worker where
supported. Run the usual fleet installer with:

```bash
./install.sh --target example-fleet --yes --stargate-ref "$STARGATE_SHA" \
  --preview-backend cloudflare --preview-url https://previews.example.com \
  --preview-cloudflare-credentials-file "$PREVIEW_CREDENTIALS_FILE"
```

The fleet saves the backend choice and the credential file path for reruns.
When supplying the path directly to `subspace-setup` or setting
`mockupPreviews.cloudflareCredentialsFile` in `fleet.json`, use an absolute
path to a root-owned private file on the VM. Systemd passes it to the publisher.
The Cloudflare management token stays on the operator workstation.

Captains keep using `stargate_serve`. The publisher uploads static files to
Workers Static Assets. A preview is served for seven days. The Worker
requires Cloudflare Access authentication for every file. Remove any
operator site with `"upstream": "previews"` from the fleet configuration
before switching to Cloudflare. The new backend starts with an empty
snapshot. To return to workstation-only Caddy previews, use
`--preview-backend caddy --preview-url tunnel`. Withdraw any Cloudflare
previews you want removed immediately while the Cloudflare publisher is still
active. Other Cloudflare previews continue to expire on their original schedule.

### Screenshots

Agents always need to take screenshots, of web pages and of desktop apps, so
every fleet VM gets the means in its base install, whatever its toolchains:

- **A virtual display**: Xvfb (with `xvfb-run` and `xauth`) and working
  keyboard maps (`x11-xkb-utils`, whose `xkbcomp` Xvfb needs to start, and
  `xkb-data`), with basic fonts (DejaVu, Liberation, FreeFont, Noto colour
  emoji and the X core fonts). A desktop app runs under
  `xvfb-run -a -s "-screen 0 1280x800x24" <app>`.
- **A headless browser**: Playwright's Chromium and its headless shell, at the
  revision the pinned Playwright names, installed by root into
  `/opt/subspace-fleet/browsers`. Its shared libraries come from the
  distribution's packages, never from Playwright's `--with-deps`.
- **The Playwright command line**: `playwright` on every officer's and crew
  member's `PATH` (`/opt/subspace-fleet/bin/playwright`), the pinned
  Playwright run by a pinned Node from the shared toolchain store, pointed at
  those browsers. Officers and crew have no outbound network to download a
  browser, so it never does: `playwright screenshot https://example.com
  shot.png`, or `playwright screenshot --full-page` for a whole page.
- **Mermaid rendering**: `mermaid-render diagram.mmd diagram.svg` exports
  a vector diagram and `mermaid-render diagram.mmd diagram.png` takes a
  screenshot of just the diagram. Write the Mermaid syntax in the `.mmd`
  file without Markdown fences. The command uses the installed browser
  offline so private diagrams stay on the VM. The rear admiral can also pass
  `-` as the input to author a diagram on standard input.
- **Flint charts**: the local `flint` [MCP server](https://microsoft.github.io/flint-chart/#/mcp)
  and bundled authoring skills are available to officers. The server
  validates, compiles and renders chart specifications with inline
  `data.values`. OpenCode also installs the five Flint skills in its skill
  directory. From a shell, `flint-render chart.png < chart.json` writes a PNG
  and `flint-render chart.svg < chart.json` writes an SVG. Captains on a fleet
  with the Subspace API can upload the PNG using `subspace_files.upload_file`
  and include the returned attachment reference in an IRC reply.

Every version is pinned in one place,
[`lib/screenshots/package.json`](lib/screenshots/package.json): Playwright, Mermaid and Flint
(with its `package-lock.json`, so `npm ci` checks each package's integrity
hash and runs no package scripts), the Chromium revision that Playwright
names, the Node that runs it, and the distribution packages for Ubuntu
24.04 and Debian 12 on amd64 and arm64. An upgrade is a deliberate change
there, then `npm install --package-lock-only --ignore-scripts` in that
directory. The installer's dry run says what a run adds, so an existing
fleet gains the tools on its next run and its dry run says so. A package
apt does not offer, or a browser download that fails, is reported and does
not stop the install; the next run tries again.

After every install, the installer takes a screenshot of a local page under
`xvfb-run` and renders Mermaid and Flint PNGs. It runs all three with the tool environment
of a captain with crew when one is available. It prints `Screenshot check ...
PASS` or a warning identifying the failing command, and continues the install.

A repository's own Playwright downloads its own browsers into the officer's
`~/.cache/ms-playwright`, which needs network the lockdown does not give
officers; one pinned to this Playwright version can use the installed
browsers with `PLAYWRIGHT_BROWSERS_PATH=/opt/subspace-fleet/browsers`.

To do without them, set `"screenshots": false` in `fleet.json` (on a VM set
up with `subspace-setup`, `/root/fleet/fleet.json`, which setup keeps) and run
the installer or `sudo subspace-setup` again. This also turns off the Flint MCP
registration and managed skills. To remove the installed binaries and packages, use
what an earlier run installed, `sudo rm -rf /opt/subspace-fleet/playwright
/opt/subspace-fleet/browsers /opt/subspace-fleet/bin/playwright
/opt/subspace-fleet/bin/mermaid-render /opt/subspace-fleet/bin/flint-chart-mcp
/opt/subspace-fleet/bin/flint-render` (the
distribution packages stay).

### Toolchains

`toolchains` in `fleet.json` names the tools the fleet's repositories need,
by [mise](https://mise.jdx.dev) tool specification, and `systemPackages` the
Debian packages:

```json
"toolchains": {
  "node": ["22.11.0", "24"],
  "dotnet": "8.0.404",
  "pnpm": "9.12.3",
  "rust": { "version": "1.99.0", "options": { "components": "clippy,rustfmt" } },
  "cargo:cargo-nextest": "0.9.100",
  "github:example/release-tool": "2.4.0",
  "conda:openssl": "3.4.0"
},
"systemPackages": ["zsh", "clang", "pkg-config", "libssl-dev"]
```

- **A tool** is a plain mise name (`node`, `dotnet`, `terraform`) or a
  backend and a name: `aqua:`, `asdf:`, `cargo:`, `conda:`, `dotnet:`, `gem:`,
  `github:`, `gitlab:`, `go:`, `npm:`, `pipx:`, `ubi:` or `vfox:`. Its value is
  a version or channel (`24`, `1.99.0`, `stable`, `latest`), a list of up to
  eight, `false` (only useful to turn off the default Node), or an object with
  `version`, optional `install` (`shared` or `user`, below) and optional
  `options`. The first version is the default where a repository pins none.
- **Options** are mise tool options and apply to every version of the tool.
  The installer passes `components`, `targets`, `profile`, `bin`, `bin_path`,
  `exe`, `rename_exe`, `asset_pattern`, `matching`, `version_prefix`,
  `filter_bins`, `runtime`, `features`, `default-features`, `crate`, `locked`
  and `channel`, and refuses any other, such as `postinstall` or
  `install_env`: root installs the shared tools, and no setting may make it
  run a command. Each is checked for what it is for: `bin`, `exe` and
  `rename_exe` are file names, never paths; `bin_path` is a directory inside
  the tool's install directory (relative, without `.` or `..`); `components`,
  `targets`, `filter_bins` and `features` are names separated by commas;
  `profile` is `minimal`, `default` or `complete`; `locked` and
  `default-features` are `true` or `false`; the rest are plain names (a
  `channel` is a name, never an address). Detection reports an option it
  cannot carry over in its "could not determine" list. Since mise applies one
  set of options to every version of a tool, confirming a version whose
  options differ from the tool's joins them: `components`, `targets`,
  `filter_bins` and `features` are combined (two repositories pinning Rust
  1.99.0 with `clippy` and 1.98.0 with `rustfmt` give both versions both),
  and any other option must agree, or setup stops and says which to choose.
  The proposal shows the result on each item before anyone confirms it, and a
  version that is configured already but without an option a repository asks
  for is proposed again, so confirming it adds the option.
- **Names are strict.** They end up on command lines run as root, so a tool,
  version, option or package that is not plainly a name or a version is
  refused before anything is installed.
- **Packages are only ever installed.** A package name must be one apt knows
  exactly, with no version (`=`), release (`/`), architecture (`:`) or
  pattern, and never ending in `-`, which `apt-get install` reads as "remove
  this package". apt runs from `/` with `--no-remove`, so it stops rather than
  remove anything to make room.
- Existing fleets' values, such as `{"node":"24","go":"1.26","rust":"stable"}`,
  keep their meaning.

**What installs where.**

| What | Installed by | Where | Who sees it |
| --- | --- | --- | --- |
| `systemPackages` | root, with apt | the system | everyone |
| A shared tool (the default) | root, with mise, as explicit `tool@version` arguments, from `/opt/subspace-fleet` | `/opt/subspace-fleet/toolchains`, the shared store | every officer and crew member, through mise's system data directory |
| A per-user tool: `rust`, `dotnet` and `yarn`, and the tools of backends that run third-party code while they install (`cargo:`, `npm:`, `gem:`, `pipx:`, `asdf:`, `vfox:`, `conda:`), by default; or `"install": "user"` | each officer's Linux user, with mise, as explicit `tool@version` arguments, from its home | the officer's own `~/.local/share/mise` | that officer and, since crew run as their captain's user, its crew |

Neither install runs mise, a package manager or anything else inside an
agent's checkout, so no repository's configuration reaches root. Rust is per
user because rustup keeps its toolchains in the user's home and installs a
repository's pinned toolchain and components when they are first used, which a
read-only shared store cannot; `cargo:` tools build with that Rust.

**Install-time code never runs as root by default.** `cargo:` runs build
scripts, `npm:` lifecycle scripts, `gem:` native extension builds, `pipx:`
package builds, `asdf:` and `vfox:` plugin scripts, and `conda:` packages may
carry link scripts, all from third parties. Their tools install as each
officer's user. Root's mise has those backends disabled
(`MISE_DISABLE_BACKENDS`, with `pypi:` too), so a plain tool name that mise's
registry resolves to one of them, such as a tool published only on npm, fails
as root instead of running its code, and the install stops saying so; give it
`"install": "user"` (Yarn, which the registry installs with a plugin or npm,
is per user by default). In mise's registry, `azure-cli`, `gcloud`, `lua`,
`php`, `playwright`, `poetry`, `prettier`, `trunk`, `turbo` and `vercel` are
among them. To install
such a tool once for the whole fleet as root, mark it explicitly:
`"npm:@example/cli": {"version": "1.2.0", "install": "shared"}`, which also
enables that backend for root's installs. Detection never proposes `shared`
for them; only the operator can mark it, in `fleet.json`.

**.NET is per user too.** The `dotnet` host finds SDKs in one root,
`DOTNET_ROOT`, and nowhere else, so every SDK must be in the same root for
`global.json` to choose among them, and an SDK a repository pins that the
fleet has not got installs into that root on first use. Each officer's root is
its own, `~/.local/share/mise/dotnet-root`, which it can write. A .NET marked
`"install": "shared"` goes into `/opt/subspace-fleet/toolchains/dotnet-root`
instead, once for the fleet, but then an SDK a repository pins that the
fleet has not got cannot install (officers cannot write the shared root):
confirm every SDK the repositories pin. The installer never removes a tool or
package taken off the list; the dry run names them as left installed. The
weekly tools service updates shared tools as root and per-user tools as each
officer, within their configured versions.

**The environment officers and crew run their tools in.** Each OpenCode
engine, and the gateway of a Claude Agent SDK officer, which runs that
officer's tools, gets:

- a mise data directory of its own, `~/.local/share/mise`, with its shims first
  on `PATH`, then the shared store's shims, then `/opt/subspace-fleet/bin`;
- the shared store as mise's system data directory (`MISE_SYSTEM_DATA_DIR`) and
  `/etc/subspace-fleet/toolchains.toml`, rendered from `toolchains`, as mise's
  system configuration, so every configured tool is the default where a
  repository pins nothing else;
- mise configuration trusted in its workspace and its crew's worktrees (the
  rear admiral's: its workspace and reference checkouts), so a repository's
  own `mise.toml` applies there, and a version it pins that the fleet has not
  got installs into the officer's own data directory on first use;
- a private temporary directory, `TMPDIR=/tmp/ss-<id>`, mode `0700`, which the
  engine makes in its service's private `/tmp`: tests that drive Git fail
  with a temporary directory inside the home;
- `DOTNET_ROOT` when a .NET SDK is configured: its own
  `~/.local/share/mise/dotnet-root`, or the shared store's for a .NET marked
  shared.

The separation between officers is unchanged: each officer's data directory
lives in its own home (mode `0700`), and crew share their captain's.

**Working the list out from the repositories.** `subspace-setup` asks: derive
the toolchains from the repositories, list them, or none ([INSTALL.md](../INSTALL.md#decide-with-the-user),
question 21).

- `--toolchains derive`: once the run has cloned the repositories, setup reads
  them on the VM, private ones included, from the rear admiral's reference
  checkouts, and prints a proposal. Nothing in it is installed until someone
  confirms it.
- `--toolchains node@22.11.0,pnpm@9.12.3` and `--system-packages zsh,clang`
  confirm items, from a proposal or by hand. `--toolchains=-pnpm@9.12.3` or
  `--system-packages=-zsh` takes one off the list (with `=`, since the value
  starts with a hyphen).
- `--toolchains none`, the default, proposes nothing.
- `sudo subspace-setup toolchains` shows what is confirmed, where each item
  came from, what was declined and what waits for an answer;
  `sudo subspace-setup toolchains detect` proposes now, `--all` reads every
  repository again, and `--json` prints the proposal as JSON for an agent.
  With the fleet installer alone, `sudo /opt/subspace-fleet/lib/toolchains.py
  detect` prints the same proposal.

Detection reads files as data. It never runs mise, a package manager, Git or
anything else from a repository, and skips dependency and build directories
and files over 1 MiB. It never follows a symbolic link, at any component of a
path, even while the mirror service refreshes the checkout: it opens each
directory relative to the one it already holds open and each file relative to
its directory. A repository's files are less trusted than the operator, so
nothing in them can stop setup: a file detection cannot read is listed under
"could not determine", and if detection fails altogether, setup says so and
carries on to the lockdown. Its sources, most confident first:

| Confidence | Source | Proposes |
| --- | --- | --- |
| high | `mise.toml` and mise's other file names, at any depth; asdf's `.tool-versions` | each tool and version, with the options above |
| high | `rust-toolchain`, `rust-toolchain.toml` | Rust's channel, components and targets |
| high | `global.json` | the SDK, honouring `rollForward`: `disable` and the patch policies the exact SDK, `latestFeature` the minor version (`8.0`), `latestMinor` and `latestMajor` the major |
| high | `packageManager` (and `volta`) in `package.json` | an exact pnpm, Yarn or Bun |
| high | version files: `.node-version`, `.nvmrc`, `.python-version`, `.ruby-version`, `.terraform-version`, `.go-version` and others | that version |
| medium | `engines` in `package.json`, `go.mod`, `requires-python` in `pyproject.toml` | a request whose installed version meets the range: mise installs the newest version a prefix names, so `>=22.11.0 <22.12.0` proposes `22.11`, never `22` |
| medium | CI workflows: set-up actions with their `with:` keys, and `apt-get install` lines | that tool and version; those packages |
| low | documentation: `apt-get install` in code blocks of READMEs, install and contributing guides and `docs/` | those packages, proposed only |

A version belongs to the `uses:` of its own workflow step, wherever `with:`
sits in the step; `jdx/mise-action`'s `version:` is mise's own. Workflows are
read with a small YAML reader (the VM's Python has no YAML module) that
handles block and flow collections (`with: {version: '9.12.3'}`), quoted
keys and values, and literal and folded (`run: >`) block scalars. A workflow
that uses what it does not read, such as anchors, aliases, tags or merge
keys, is listed under "could not determine" with the line, since requirements
there may be missing from the proposal. A range or
prefix that another proposed version meets is joined to it, with both
sources, so `engines: {"node": ">=20"}` beside a `.tool-versions` pin of
`22.11.0` proposes that one version; one that a configured version (or, for
Python, the system's) meets is listed as already configured.

Each item says its confidence, every file and line it came from, where it
would be installed and whether it is already. The proposal then lists what
detection could not determine: repositories it cannot read, versions from a
matrix, a secret or an expression, Docker-only steps and Compose services,
licensed builds, jobs for macOS or Windows, and tests that need a database. It
ends with the setup command that confirms every high and medium item, for the
person to edit; documentation-only items are left out of it.

**Re-runs.** Setup records what was confirmed in `/root/fleet/toolchains.json`,
each item with its source and date, and writes `toolchains` and
`systemPackages` in `fleet.json` from it. A fleet's first run under this
installer records `fleet.json`'s toolchains as they are. Later runs:

- keep every confirmed item; one taken out of `fleet.json` by hand is kept,
  with a line saying how to remove it, and one added by hand is recorded. A
  hand edit is a difference from what setup last wrote into `fleet.json`,
  which the record keeps, so a run that stopped between writing the record
  and writing `fleet.json` is finished by the next, never undone by it;
- propose only from repositories added since the last answered proposal;
- record a proposal's unconfirmed items as declined once it is answered, and
  never propose them again unless `toolchains detect --all` asks. A proposal
  with nothing to confirm, because everything in it is configured already or
  named only by documentation, counts as answered at once, and says so.

**Dry run.** `--dry-run` lists each tool with where it goes and whether it is
installed, each system package with whether apt has it, what is no longer
configured (and stays installed), and the officers' environment. Setup's dry
run also prints the proposal when the repositories are already cloned.

**Checking that the tools work.** `--verify-toolchains`, on `subspace-setup`
or the fleet installer, runs each repository's basic check after installing,
as a crew member would: as its captain's Linux user, in a crew worktree, with
the engine's environment. It asks each tool the repository's files name for
its version (`node --version`, `dotnet --version`, `rustc --version`, ...) in
the directory of the file that names it, so `global.json`, `rust-toolchain`
and the repository's mise files resolve as they will for the crew, and
compares that version with what the file asks for: a tool that runs at
another version fails, and one the system already provides, such as Python
for a `requires-python`, passes when its version meets the request. Then it
runs the repository's own `check`, if `fleet.json` gives one (`"check": "make
check"` on the repository). It prints pass or fail per repository, with every
failure, and never fails the install.

### Build preparation and recovery

The installer creates a private `~/.local/state/subspace/handoffs` for each
captain and checks the captain and crew checkouts for dangling Cargo target
links. Use separate task directories there for drafts and logs. Private
temporary files disappear when the engine stops.

With `--verify-toolchains`, every captain also checks the fleet defaults
from home, including Cargo with configured Rust and the mbx and prek shims
when configured. This checks the first version of each supported tool.
The more expensive repository checks above still run once. After a tool
upgrade rerun `sudo /opt/subspace-fleet/lib/runtime.py prepare-builds`.
Inspect failures before dispatch. The installer reports them and continues.

For a fleet using prek and Mr Boxington, merge these entries into the
existing settings in `fleet.json`. Replace `example` with the repository ID.

```json
{
  "toolchains": {"mr-boxington": "2.0.0", "prek": "0.6.0"},
  "maintenance": {"prekRepositories": ["example"], "mbxMinFreeGiB": 80}
}
```

Both maintenance options are off by default. Choose repositories that
require both pre-commit and pre-push. While the account is idle the
installer uses normal prek migration, keeps the fleet push guard as
`pre-push.legacy` and refuses to replace custom hooks. If the account
is busy, rerun preparation after the build drains. This does not enable
a global Cargo wrapper.

The hourly cache timer runs `mbx gc` as each idle captain below the
configured free GiB threshold on the cache volume. Use one timer per
cache. Collection can evict older build outputs and does not reserve
space. Check disk space before cold builds and keep drafts outside targets.

For a reported broken target, confirm the owning worktree and stop scheduling
builds there. As that checkout owner, from the package directory, run
`python3 /opt/subspace-fleet/lib/build_health.py --checkpoint target`.
This moves only a dangling, Git-ignored link into a new directory inside the worktree’s Git metadata.
The command prints the saved path. To undo, move it back only while idle
and when nothing has replaced it. Never overwrite another build.

### Channels

**Every fleet has the same standard channels**, named from its slug, and the
desktop recognises them by name:

| Channel | Name | Who is there | What it is for |
| --- | --- | --- | --- |
| Starbase | `#<slug>-starbase` | Admirals and the rear admiral | People talk to the rear admiral and to each other. |
| Fleet command | `#<slug>-command` | The rear admiral and every captain | The rear admiral and the captains coordinate. Agent dispatch offers and assigns issues here and captains answer here. |
| Ship | `#<captain-id>`, one per captain, named after the captain (`#<slug>-<captain-id>` in a fleet installed with [fleet-prefixed names](#officer-names)) | The captain, the rear admiral and the other captains | The captain's own channel, where people talk to it. |

Starbase and fleet command keep the fleet's slug: several fleets can share
one IRC server, and each has its own two. A ship channel carries the
captain's own name, which is unique on the server and in the organisation
([Officer names](#officer-names)), so it needs no prefix. The desktop reads
all three from the fleet's records in the Subspace API.

The installer always creates them: it seeds them on local Ergo, puts them in
the bundle for a [shared server](../INSTALL.md#one-fleet-or-several-shared-irc),
and prints them in `--dry-run`. On a server it does not manage, the officers
create them by joining; registering them there is optional. Their names are fixed. `irc.starbaseChannel`,
`irc.commandChannel` and a member's `channel` may be left out or set to the
standard name; any other value is refused, as is a slug or captain ID that
makes a name longer than 50 bytes (IRC and Stargate's limit) or a captain ID
of `starbase` or `command`. Extra channels are welcome: seed initiative
channels with `irc.compose.channels` on local IRC, register them on a shared
server, and list them on the initiative. The names are defined once, in
[`lib/standard_channels.py`](lib/standard_channels.py).

The rear admiral joins every standard channel. Each captain joins its own
ship channel, fleet command and the other ship channels. Allowlisted humans
can start or reply to a conversation in Starbase without tagging the rear
admiral. The same applies in a captain's own ship channel.
Elsewhere, fleet command included, tag an agent by its current IRC nick to
wake it; the rear admiral tags a captain the same way. The installer sets
Stargate's `dmPolicy` to `redirect`. A plain DM gets a notice pointing a
signed-in sender to the officer's own channel. A verified decision outcome
DM from the rear admiral can wake the receiving captain. Stargate verifies the
sender's SASL account and keeps human authority separate from agent
requests. Crew are not on IRC: ask the captain, who relays to its crew
through Stargate's crew tools. Stargate uses IRC message IDs for strict wake
rules. [Agent dispatch](#agent-dispatch) addresses one captain at a time.
Ready for agents offers and legacy assignment notices use fleet command.
Capacity-aware assignment requests go to the captain's ship channel.

### Fleet Audit

For a new local IRC installation, the installer creates a private `#<slug>-audit` channel by default
and configures every officer's Stargate registration to mirror incoming and
outgoing DMs there. When [ship-channel assignment requests](#agent-dispatch)
are enabled, [Stargate v0.54.0](https://github.com/aiconsultancy/stargate/releases/tag/v0.54.0)
and later also post confirmed requests there. Each entry links to the rear
admiral's original ship-channel message without mentioning the captain.
The installer grants channel access to the fleet's officer accounts
and to the allowlisted people seeded on that IRC server. Join the channel
with one of those accounts to see the mirror. Channels shows it as **# fleet-audit**
beside Starbase and Fleet Command when connected to the Subspace API.

On remote IRC, register `#<slug>-audit` as invite-only and secret, and grant
access to the intended readers and every officer account before running the
installer with `--fleet-audit`. On Ergo, use `+Cimnst` and
`ChanServ AMODE #<slug>-audit +v <account>` for each permitted account.
The installer signs in to query the channel's modes before it enables mirroring.
Switching to a different remote IRC connection requires opting in again.

For a local IRC installation that predates Fleet Audit, opt in with
`--fleet-audit` after checking that the name is available. The local seeder
refuses an existing channel with an unexpected founder, member, persistent
grant or invite exception. Reconcile its access before enabling the mirror.
Use `--no-fleet-audit` to disable mirroring. For a manually managed
`fleet.json`, set `irc.fleetAudit` to `true` or `false`. If a ship or another
local channel already uses the audit name, it keeps the name and the
installer leaves the default mirror off. Explicitly enabling it reports the
conflict. A pinned local IRC checkout needs a channel seeder with
`privateAccounts` support. A pinned Stargate needs
[DM audit support](https://github.com/aiconsultancy/stargate/blob/main/docs/irc.md#dm-audit).

Audit messages do not start agent turns. The mirror contains DM text, including
redirect notices, and Stargate withholds text that resembles credentials.
Only grant access to people authorised to read the fleet's DMs.

### Local IRC and TLS

Set `irc.mode` to `local`, omit `irc.host` and `irc.tls`, and set
`irc.compose.ref` to the full commit SHA of a Subspace IRC revision that
supports `IRC_CHANNELS_FILE`. Set `irc.compose.operator` and the matching
`ircOperatorPassword` in your secrets file. The installer installs Docker
Engine from Docker's apt repository and runs that Compose project under systemd.
Ergo seeds the fleet's SASL accounts from the private secrets file. To seed
a human login, include its account in `irc.allowedAccounts` and its password
in `ircPasswords`. Account names in local mode are lowercase. Passwords must
fit 72 UTF-8 bytes and follow Ergo's passphrase rules. Supply the operator
password only in `ircOperatorPassword`. To rotate an existing account password,
change it in Ergo before updating the fleet secrets file and upgrading.

Ergo registers the fleet's [standard channels](#channels) when the
container starts. The installer generates `IRC_CHANNELS_FILE`.
Add the intended initiative channel names to `irc.compose.channels` to seed
them at the same time. The operator is the founder of seeded channels.
For existing channels, keep the configured founder consistent. To manage
access later, sign in as the operator and use your client's operator
login prompt or `/oper <operator> :<password>`.

Plain IRC and IRC WebSocket listen on loopback. To make the VM's Ergo
available to other machines, set `irc.compose.serverName` to its TLS name,
`tlsCert` and `tlsKey` to absolute PEM paths on the VM, and `tlsBind` to a
private or deliberately exposed interface IP. Set `irc.advertise` to the
corresponding host, port and `"tls": true` for desktop clients. Other fleets
use that same TLS endpoint in remote mode. They can trust a private CA with
`irc.caFile`. For several fleets, we recommend a shared server of its own
rather than one fleet's Ergo:
[Run the shared IRC server in a container](../INSTALL.md#run-the-shared-irc-server-in-a-container).

### IRC sign-in

When guided setup runs both Ergo and a development-sign-in API on one VM,
they share an authentication hook over the private API Compose network.
The API's signing secret is mounted only into the API. Ergo receives the
separate hook token. The advertised IRC addresses are the loopback listener
ports. An existing operator-configured IRC issuer is retained. A fleet set
up for
[workstation pairing](../docs/private-access.md#an-existing-private-network)
shares the hook the same way, with the `pairing:` organisation, and its
settings are setup's on every run. With its private network on, the fleet
advertises the private name, port 6697 with TLS, which `IRC_AUTH_SERVERS`
also lists beside the loopback ports.

If a managed shared Ergo server uses the API selected by `--api-target` or
`--api-url`, first configure that API to issue credentials for the shared
IRC server. Set its `IRC_AUTH_SERVERS`, `IRC_AUTH_ORGANISATION`,
`IRC_CREDENTIAL_SECRET_FILE` and `IRC_AUTH_HOOK_TOKEN_FILE`. On the shared
IRC VM, install the matching hook token in a root-only file and run:

```sh
sudo subspace-setup irc-server --auth-api-url https://subspace.example.com \
  --auth-api-token-file /root/irc/hook-token
```

The API address must be reachable from that VM over HTTPS. Use
`--auth-api-ca-file` to trust a private CA for the API. The server retains
those settings across reruns. Clear the hook with `--auth-api-url ''`.

`irc.auth` sets how the rear admiral and the captains sign in to IRC:
`certificate` (SASL EXTERNAL) or `password` (SASL PLAIN). Guided setup uses
certificates for fresh fleets and retains existing sign-in modes. Crew have no IRC accounts,
and the [medical ship](#medical-ship) keeps its own password either way.

**With certificates, no IRC password exists for an officer.** The installer
gives each officer a P-256 key and a self-signed certificate, generated on
the VM at the first install, and keeps them across upgrades in one PEM
bundle, `/etc/subspace-fleet/irc-certs/<officer-id>.pem`. The bundle is
owned by the Linux user whose gateway serves the officer
(`ss-fleet-gateway`, or the officer's own user for a Claude Agent SDK
officer), with mode `0600`, and the gateway's Stargate registration names it
as `clientPemFile`. The installer refuses officer entries in `ircPasswords`
and passes no password to the gateway.

The pinned Stargate takes exactly one of `passwordEnv` and `clientPemFile`
per account, presents a client certificate only over TLS, and reads only an
owner-only regular file of its own user, at most 64 KiB, whose first
certificate matches an unencrypted private key (`PRIVATE KEY`,
`EC PRIVATE KEY` or `RSA PRIVATE KEY`). `--dry-run` and every render check
the same, so a bundle Stargate would refuse stops the installer instead.

**Bind the fingerprints on an unmanaged IRC server.** An officer can sign in only
once its certificate's fingerprint is bound to its account. `--dry-run` and
the install summary print one line per officer, with the SHA-256 fingerprint
in the lower-case hex form Ergo's NickServ takes, and never key material:

```text
/msg NickServ CERT ADD ouzel 4b1d…0c9e
```

Send each line as an IRC operator whose operator class has Ergo's `accreg`
capability, or signed in as the account itself, leaving out the account name.
On another server, bind the same fingerprint as its services expect. A dry
run writes nothing, so a certificate the VM has yet to generate shows its
fingerprint only in the install summary. Print them again at any time with
`sudo /opt/subspace-fleet/lib/runtime.py irc-fingerprints`.

**Bring existing certificates.** A fleet whose IRC server already has
certificates bound can supply them: put each officer's certificate and its
unencrypted key, certificate first, in
`<secrets-dir>/<officer-id>/irc-client.pem` with mode `0600`, as for
[GitHub App keys](#github-apps-per-fleet-member). Dispatch carries them in its
private bundle. The installer checks each one and installs it in place of the
officer's current bundle, printing the old and new fingerprints when it
replaces one. Later runs keep it, with or without the secrets directory.
`--dry-run` with the secrets directory prints a supplied bundle's
fingerprint, so you can bind it first. To replace a certificate, supply a new
bundle, or delete the officer's bundle under `/etc/subspace-fleet/irc-certs/`
and run the installer again to generate one; then bind the new fingerprint
and remove the old one with `NickServ CERT DEL`.

**Keep passwords.** For a server that cannot do SASL EXTERNAL, set
`"auth": "password"` under `irc` and supply each officer's password in
`ircPasswords`. A remote fleet installed before certificates became the
default has those passwords: the installer refuses it, a dry run included,
until you either set `"auth": "password"`, or move to certificates. The
installed fleet keeps signing in with its passwords until the upgrade, so
to move without a gap, work on your copies of the inputs in this order:

1. In your secrets file, remove the rear admiral's and the captains'
   entries from `ircPasswords` (keep any for allowlisted humans in local
   mode). In `fleet.json`, leave `irc.auth` out or set it to
   `"certificate"`.
2. Generate each officer's bundle yourself and put it in your secrets
   directory as `<officer-id>/irc-client.pem`, mode `0600`, for example

   ```sh
   umask 077
   openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
     -pkeyopt ec_param_enc:named_curve -nodes \
     -days 3650 -sha256 -subj "/CN=ouzel" -keyout key.pem -out irc-client.pem
   cat key.pem >> irc-client.pem && rm key.pem
   ```

3. Run the installer with `--dry-run` and those inputs, such as
   `sudo ./install.sh upgrade --config ~/fleet.json --secrets-dir ~/fleet.secrets --dry-run`.
   It prints a `NickServ CERT ADD` line with each supplied bundle's
   fingerprint, marked `(supplied)`.
4. Bind those fingerprints on the IRC server.
5. Upgrade with the same inputs, without `--dry-run`.

Without step 2 the dry run cannot print fingerprints, because the VM
generates the certificates during the upgrade: the install summary prints
them, and the officers stay off IRC until you bind them.

**With `subspace-setup` and a remote server**, officers sign in by
certificate too, unless `--irc-auth password` says otherwise. Without the
option, setup keeps how the installed fleet signs in (its
`/etc/subspace-fleet/fleet.json`, which the fleet installer alone may have
changed), else its own earlier choice; a remote fleet it set up before this
release keeps passwords. Setup keeps each officer's bundle in
`/root/fleet/fleet.secrets/<officer-id>/irc-client.pem`, from where the
fleet installer takes it: the installed fleet's bundle when there is one, so
a fingerprint already bound stays valid, else a new one, made once. It
prints, for each officer, its account, its
SHA-256 fingerprint and the two lines the server's operator runs:

```text
/NS SAREGISTER ouzel
/NS CERT ADD ouzel 4b1d…0c9e
```

A dry run generates nothing, so it prints these only for certificates a
real run has made. When you hold an operator credential whose class has
NickServ's `accreg` capability, pass `--irc-operator NAME` and
`--irc-operator-password-file FILE` (a root-only file with mode `0600`; from
your machine, the host installers copy it for that run and remove it
afterwards). On a server that admits only signed-in connections (Ergo's
`require-sasl`), whose operators are not accounts, also pass
`--irc-operator-account NAME` and `--irc-operator-account-password-file FILE`
(the same rules) for an IRC account the connection signs in to first by SASL
PLAIN; without them setup stops when the server answers `ACCOUNT_REQUIRED`,
naming these options. Setup then opers up (`OPER`) and, before any officer
starts, sends both lines for every officer whose certificate does not sign in
yet, binding a certificate only to an account `SAREGISTER` has just created:
it never changes an existing account's certificates, and stops, naming the
account, when one exists without the officer's certificate. It then checks
that each certificate signs in by SASL EXTERNAL as its account, stopping if one does not. A dry run with
the credential only checks it and reports which certificates already sign
in. The passwords are sent only to the server, over TLS, and never printed or
saved.

**Managed Ergo** creates certificate-only accounts and binds their
fingerprints during startup. In local mode, guided setup generates a
persistent server certificate for the loopback TLS listener and makes
Stargate trust it. For an upgraded shared server, a new fleet's bundle
carries fingerprints. Existing bundles and older shared servers can use
passwords. To keep an installed local fleet working, guided setup preserves
its sign-in mode on reruns. Human and operator passwords are still seeded.

### Channel history

Unless its configuration says otherwise, Ergo keeps messages in memory only
and loses them on every restart. A server built from this version's
[`subspace-irc/`](../subspace-irc/README.md) saves every channel by default.
Older versions saved registered channels only. The installer registers a
fleet's own channels on the servers it sets up, so those were saved, but a
channel that an operator opened without registering it was not. Setup cannot
see which version or settings a shared server has, so it ends with a reminder
to check. An older server needs this:

- **A shared server set up with `irc-server`:** repeat its
  `./install.sh irc-server` command, with the same `--target`, from a checkout
  of this version. Adding a fleet does not update it.
- **A container you host:** rebuild its image from this version, and deploy
  that with the server's existing data volume.
- **A fleet's own server:** repeat its `./install.sh` command, with the same
  `--target`, from a checkout of this version. `subspace-setup` on the VM
  uses the version already there. If you maintain `fleet.json` yourself, set
  `irc.compose.ref` to a Subspace commit that has this setting.
- **Any other Ergo server:** its operator needs a history database under
  `datastore` (`sqlite`, `postgresql` or `mysql`) and these settings, then
  restarts it.

```yaml
history:
    enabled: true
    persistent:
        enabled: true
        registered-channels: opt-out
        unregistered-channels: true
```

## Officer names

**An officer has one name, its ID** (`ouzel`): its IRC account and nick, its
agent name and IRC nick in the Subspace API, and its Stargate registration
ID, by which Stargate's Fleet API lists its ship. The desktop's Ship panel
finds a captain's ship in the Fleet API by the captain's IRC nick, so the
three must be the same name. A captain's ship channel is named after it,
`#ouzel`. Starbase and fleet command keep the fleet's slug
([Channels](#channels)). `fleet.json` says so with `"officerNames": "plain"`,
which `subspace-setup` writes for every new fleet.

**Names are unique on the IRC server and in the organisation**, compared
without case: two fleets on one server cannot both have an `ouzel`. The IRC
server's accounts are unique by nature, and the API refuses a taken agent
name or IRC nick, naming the agent and fleet that hold it. Before it changes
anything, setup, and its `--dry-run`, checks each officer's name:

- on a remote IRC server with certificate sign-in, with NickServ `INFO`. A
  server that admits only signed-in connections is asked through
  `--irc-operator-account`, or through an officer certificate that already
  signs in. A name registered to an account that the officer's certificate
  does not sign in to stops setup;
- with the API on this VM, against its agents, when it is running and
  offers development sign-in. On a fleet set up for workstation pairing,
  the API checks the names, the owner's username among them, only as it
  provisions the fleet, once private access is already off: a taken name
  stops setup then, and its refusal says to choose another;
- with a [hosted API](#a-hosted-subspace-api), with
  `POST /api/v1/agents/enrol/check` and the fleet's enrolment token, which
  changes nothing and uses none of the token's uses.

It also refuses two officers whose names differ only by case or
punctuation. When a name is taken, pick another name for that officer.

**Fleets installed before plain names keep their names.** Their officers'
accounts carry the fleet's slug (`example-fleet-ouzel`), as do their ship
channels (`#example-fleet-ouzel`), and a captain's agent name is its
account. Every re-run keeps them: setup records `"officerNames": "prefixed"`
for such a fleet, and the fleet installer reads a `fleet.json` without
`officerNames` the same way. Their ships show as "Not listed" in the
desktop's Ship panel, because the Fleet API lists each ship by the
captain's ID; renaming the fleet fixes that.

### Rename an installed fleet

`subspace-setup rename-officers` moves an installed fleet to plain names.
It is safe to run again after a failure: each step finds what is done, and
a run that stopped during or after the switch (step 4) resumes there.

```sh
sudo subspace-setup rename-officers --dry-run [--api-admin-token-file FILE]
sudo subspace-setup rename-officers [--irc-operator NAME --irc-operator-password-file FILE] \
  [--api-admin-token-file FILE]
```

1. **Plan and check.** It prints each officer's old and new IRC account,
   API agent name and ship channel. Before it changes anything, it checks
   the switch (step 4) as the switch will run: the fleet's answers with
   plain names and any `--crew-names`, as setup checks a new fleet's (a
   name the IRC server, the API or the installer keeps for itself is
   refused), and the `fleet.json` setup then hands the fleet installer,
   with the fleet installer's own checks and dry run (crew names across the
   fleet, pinned sessions). It prints each ship's crew as the switch
   installs them, each name with its ID. It also checks the new names on
   the IRC server and in the API: other agents' names and nicks, and
   people's usernames. A hosted API is asked only with
   `--api-admin-token-file`; without it, the dry run says the API was not
   asked. The dry run stops here. A run that resumes at the switch checks
   it the same way first.
   - A fleet with no Subspace API on its VM and no hosted API is refused:
     a fleet installed with `--api-target` keeps its agent records in
     another fleet's API, which the rename cannot reach, so keep its
     fleet-prefixed names. If no API keeps the fleet's records at all,
     pass `--no-api-records`.
2. **IRC.** With certificate sign-in it makes a new certificate for each new
   account, kept in `/root/fleet/rename/<officer-id>/irc-client.pem`: Ergo
   binds a certificate fingerprint to one account only, so the officer's
   current certificate cannot sign in to the new account while it still
   signs in to the old one. With `--irc-operator` it registers each new
   account and binds its certificate, as setup does; without it, it prints
   the `/NS SAREGISTER` and `/NS CERT ADD` lines and stops until they are
   sent. An account setup registered and then lost the connection before
   binding is recorded (`/root/fleet/irc-registered.json`), so the next run
   only binds it, or prints the one `/NS CERT ADD` line for it, rather than
   taking it for someone else's. On a shared server the installer manages, with passwords, it writes
   the fleet's new bundle and stops until the new accounts sign in (add the
   bundle there with `subspace-setup irc-server add`). The officers keep
   signing in to their old accounts throughout.
3. **The API.** It renames each officer's agent record in place with
   `PUT /api/v1/agents/{userId}`, an organisation administrator's route: the
   same user ID, key credentials, account subject and history, under the
   new name and IRC nick. The old nick stays retired for that agent alone.
   A captain's ship keeps its record, and its recorded channel moves with
   `PATCH /api/v1/ships/{id}`; a ship with no channel, as enrolment makes
   them, is given the new one. With the API on this VM, setup's own
   administrator token does this. With a hosted API, pass
   `--api-admin-token-file` with an administrator's bearer token, such as
   the identity provider's access token (a root-only file, read for that run
   only, up to the API's 16,384 characters), and Stargate's key bundle for
   each officer is copied to its new name, so the officer keeps its
   enrolled key.
4. **Switch.** It records the plain names and runs setup again, as a re-run
   with the fleet's saved answers does: the fleet installer renders each
   officer's Stargate registration, peers, fleet control and dispatch
   targets, `subspaceAgents` entry, MCP header and instructions with the new
   names, installs the new certificates and restarts the gateway. It then
   checks that each installed certificate signs in as its new account. Only
   then is the rename recorded as done (`officerRename.switched` in
   `answers.json`); until then, every run of `rename-officers` runs setup
   again and repeats the check, and says nothing about dropping the old
   accounts.
5. **What is left** is printed once the rename is done, and again by a
   later run:
   - an IRC server whose Subspace API sign-in hook lists local-only accounts
     (`IRC_AUTH_LOCAL_ACCOUNTS`): add the new names, restart it, and take
     the old ones out when they are dropped;
   - drop the old accounts as an IRC operator (`/NS ERASE <old account>`)
     once the new ones work, and the old ship channels with ChanServ when
     their history is no longer needed;
   - with a hosted API, remove Stargate's old key files, named in the
     message;
   - run the host installer again so desktops join the new ship channels.

**Work in progress.** Stargate keeps an IRC registration's queue, delivery
cursors and unpinned per-channel sessions under its account, so a renamed
officer starts those afresh; in-flight agent-dispatch offers and fleet
review proofs name the old account too. Captains' pinned root sessions, and
their crew's sessions, worktrees and queued tasks, are kept: they are keyed
by IDs, which do not change. Rename a fleet while it is idle.

**Going back**, before the old accounts are dropped: rename the API records
back (each agent may take its old nick again), put each
`/root/fleet/rename/<officer-id>/irc-client.previous.pem` back as
`/root/fleet/fleet.secrets/<officer-id>/irc-client.pem`, set
`"officerNames": "prefixed"` in `/root/fleet/answers.json` and run setup.

## Subspace API registration

With `api` set, `subspace-fleetctl register`, which the installer runs after
each install or upgrade, records the fleet in the Subspace API as the
desktop needs it: the desktop marks an agent's rank in Channels only by the
IRC nick on its API agent record, and joins the channels the fleet and its
ships record plus the initiative's own.

- **The fleet**: its name, the IRC endpoint the desktop uses
  (`irc.advertise`, else the gateway's), `vmHost`, its standard
  `starbaseChannel` and `commandChannel`, and `fleetApiUrl`, where the
  desktop reaches Stargate's Fleet API (below).
- **One ship per captain**, named after the ship, the captain's `name`, and
  recording its ship channel, `#<captain-id>`.
- **The rear admiral's agent record**, rank `rearAdmiral`, and **one per
  captain**, rank `captain`, on its ship. With plain names each is named
  with the officer's ID, which is also its IRC account; in a fleet installed
  with fleet-prefixed names the rear admiral keeps its own `name` and a
  captain its account, `<slug>-<captain-id>` ([Officer names](#officer-names)).
  Each record has `ircNick` (the officer's IRC
  account), `defaultModel` (its harness model) and `serviceTokenClientId`,
  the account subject the API knows it by: by default
  `<account>@agents.example.com`, which suits the API's development sign-in.
  With WorkOS or Entra, set the member's `serviceTokenClientId` to its
  provider subject (an Entra object ID, for example).
- **Crew have no records.** They are not on IRC, and the API records crew
  work under their captain with the crew member's name and model.

An agent name allows only letters, digits and hyphens (at most 64). The API
keeps agent names and IRC nicks in one namespace per organisation, compared
without case, with people's usernames: a new or changed name may not be
another record's name, IRC nick or username, and its refusal names the agent
and fleet that hold it. Ship names are one line of at most 64 characters,
distinct in the fleet, and a captain's account, its agent name, has no
underscores. `--dry-run` refuses a fleet with `api` that breaks these rules. The `apiToken` must belong to a human organisation
administrator: only one may register fleets and agents.

Registration is idempotent. Existing records are found by IRC nick, else by
account subject, and changed only where they differ, so a re-run writes
nothing. A renamed ship keeps its record. A captain removed from the roster
has its agent record deactivated and its ship's channel cleared (the API
cannot delete ships); add the captain back and its record is reactivated. A
fleet set up for workstation pairing is provisioned as root instead, which
finds ships by name: a renamed ship gets a second record, with the same
channel, beside the first. It leaves a removed officer's agent record active
and the captain's ship keeps its channel: setup names the officer, and an
administrator deactivates the record. To bring back a captain removed and
deactivated that way, an administrator reactivates the agent record first;
then run setup with the captain on the roster again. Until then the API
refuses the provisioning and setup stops, with private access off: running
setup again without the captain brings it back, so the administrator can
reactivate the record, and after that the captain can return. Swapping the
rear admiral and a captain is refused the same way, as the API keeps an
officer's rank: an administrator changes the record, after a run with the
previous roster has brought private access back. The installer refuses, naming
the record, to take over an agent with the same IRC nick under another account
subject, an agent of another fleet, or a name another agent already has as its
name or IRC nick.

**The Fleet API address.** The desktop reads each fleet's live state from
its Stargate Fleet API, at the `fleetApiUrl` the fleet records. With
`stargate.api` on, the installer records `api.fleetApiUrl` when it is set,
for example `https://fleet.example.ts.net:8484` for an HTTPS name on the
tailnet that you set up yourself. Otherwise it records the SSH tunnel's end on
the desktop, `http://127.0.0.1:<stargate.api.port>`: every way of reaching a
fleet (the SSH tunnel, over Tailscale or through Cloudflare) forwards that
port to the same port on the desktop's loopback. With `stargate.api` off it
records none, and `api.fleetApiUrl` is refused. The address must be `https`,
or `http` only on `localhost`, `127.0.0.1` or `[::1]`, with no credentials,
query or fragment, and is sent in the form the API stores it, so a re-run
writes nothing. Registration never sends the Fleet API's token to the
Subspace API or prints it. On a direct connection the desktop saves the
operator's token on the user's device. With a [managed read route](../docs/headscale.md#fleet-service-access)
the desktop uses a short-lived personal session and the upstream token stays
on the fleet VM.

**Pull requests in the Fleet API.** With `stargate.api` on, the installer
lists each crew worktree of a GitHub repository, by its path, with that
repository's `owner/repository` in Stargate's `api.pullRequestRepositories`,
so the Fleet API can show the pull request of a crew member's branch. It
writes the key only when the installed Stargate's Fleet API configuration
has it (from v0.42.0): v0.40 and v0.41 refuse it.
Stargate reads the branch with Git and looks the pull request up with `gh`,
both as the gateway's Linux user. Until that user can read the captains'
worktrees, which lie in their mode `0700` homes (STAR-4), and has `gh`
installed and signed in to GitHub, which the installer does not do, a
crew context's `pullRequest` stays `null`.

`subspace-setup` registers the same records with the API on its VM before it
runs the installer, so [agent dispatch](#agent-dispatch) can sign the rear
admiral in. A new fleet on a [private
network](../docs/private-access.md#an-existing-private-network), whose
`api.env` sets no `AUTH_PROVIDERS`, is set up for workstation pairing instead
(`"signIn": "pairing"` in `answers.json`, while `api.env` names `pairing`
alone), unless it uses an existing PostgreSQL. Setup sends the same fleet,
channels, ships and officers, with the owner (`--admin-email`, which must be a
real address, and `--admin-name`) and the initiative, to the API's
`auth:provision-fleet` as root, and keeps the officers' enrolment grant it
returns in the secrets directory only. Once that has succeeded, `answers.json`
records what the API was sent (`provisioned`: the organisation, owner and
officers), setup refuses another `--organisation`, `--admin-email` or
`--admin-name`, and later runs name any officer taken out of the roster since.
The fleet's record gives workstations IRC at the private name, port 6697 with
TLS, and setup derives the API's `DEVICE_TOKEN_AUDIENCE` and IRC sign-in
settings from that name on every run. At the end of the first run that
succeeds, setup prints the owner's first invite once, only when run
interactively in a terminal, and keeps it nowhere; otherwise, and on every
later run, it prints the command for one instead. Agent dispatch goes through
the officers' signed access. Demo data, `subspace-setup token`, `demo` and
`register-fleet` need development sign-in and stop on such a fleet; its
officers have plain names already, so `rename-officers` has nothing to rename.
`subspace-setup register-fleet` registers a further fleet's from its
`subspace-setup fleet-registration` output. `subspace-setup --fleet-api-url
<https address>` sets the address (`--fleet-api-url tunnel` goes back to the
tunnel's end). A further fleet's registration carries only an address given
that way, or none while its Fleet API is off: every fleet's tunnel uses the
same local ports, so the tunnel's loopback end belongs to the first fleet, and
`register-fleet` refuses a loopback address for a further fleet. Without one,
the API keeps the address it has. Setup gives the fleet's initiative no
channels of its own: the standard channels belong to the fleet and its ships.

For individually managed services, export the fleet's service metadata with
`subspace-fleetctl service-metadata` and apply it on the API host with
`subspace-setup register-fleet-services`. See the
[fleet service migration procedure](../docs/headscale.md#register-services-and-migrate-a-fleet).

**Who owns the fleet's work.** A tracker project belongs to its initiative's
fleet, or to the fleet of that initiative's nearest ancestor with one, and the
API refuses a fleet agent's assignment, or *Ready for agents* flag, in another
fleet's project. So `subspace-setup`, in its dry run and at the end of a real
run, reads the tracker as the rear admiral (through the agent listener, or a
hosted API's signing-proxy socket once the officers have enrolled; read-only)
and names, with a `WARNING`, each tracker project linked to one of the fleet's
GitHub repositories that belongs to another fleet, with the initiative that
makes it so, for example one the API's development sign-in created for its
default `local` fleet. To make that initiative the fleet's own, pass
`--initiative <its UUID>` (kept on later runs; `--initiative ''` goes back to
finding one by the fleet's name). With an API on this VM that still offers
development sign-in, setup checks that it exists, and stops before changing
any tracker record, recording nothing, if it does not; otherwise it uses it
as the fleet's initiative and assigns it, and everything below it, to this
fleet, moving it from the other fleet; the dry run says so first. Only a run
with `--initiative` moves an initiative: if another fleet takes the fleet's
recorded initiative later, a run without it leaves the initiative there,
says so and registers none for this fleet, and `subspace-fleetctl register`
likewise assigns only an initiative of no fleet. For a fleet set up for
workstation pairing, the API's provisioning makes these checks: an
initiative it cannot find, or the recorded one now in another fleet, stops
the run before any tracker record changes, keeping the recorded one, and
`--initiative` adds this fleet to the initiative beside any other. A hosted
API's administrators keep its records, as do those of an API whose fleet
setup does not register, so setup prints the request for one of them to make
instead
(`PUT /api/v1/initiatives/<id>/fleet` with the fleet's UUID, the `id` that
`GET /api/v1/fleets/<slug>` returns), whether or not it can read the tracker.
A project that lists none of the fleet's repositories is not checked.

## The API's agent listener

With development sign-in and a shared OpenCode gateway, a new fleet uses
Stargate's signed bridge by default for both the local PostgreSQL and
`--database-url-file` modes. A fleet set up for [workstation
pairing](#subspace-api-registration) always has it, as setup provisions the
fleet and its enrolment token as root. Setup registers the fleet with the
local API and issues a short-lived enrollment token scoped to that fleet. The
gateway holds the officers' keys, while their harnesses each reach its own
Unix socket. No administrator token is written to the fleet's installer
inputs.

The legacy loopback listener remains available for existing fleets and for
fleets containing only native Claude Agent SDK officers.

- **`subspace-setup --agent-listener`** enables the legacy listener:
  `AGENT_PORT=3001` and `AGENT_ORGANISATION=dev:<organisation>` in
  `/root/fleet/api.env`, the development sign-in organisation the agents are
  registered in. Existing listener settings and previous opt-outs are
  retained. Setup publishes `127.0.0.1:3001` only while the listener is on,
  and keeps `AGENT_ORGANISATION` in step with the organisation while it has
  the installer's `dev:<organisation>` form. An operator turns the listener
  off with `--no-agent-listener` and back on with `--agent-listener`. Setup
  also turns it off when `NODE_ENV` is `production`, where the API refuses it,
  and when development sign-in is off (production sign-in: WorkOS, Entra or
  pairing); the agents then have no way into the API yet, unless setup set the
  fleet up for workstation pairing, whose officers have the signed bridge.
  While it is on, setup adds `api.agentUrl: "http://127.0.0.1:3001"` to the
  fleet configuration.
- **The lockdown** keeps port 3000 (the main listener, with development
  sign-in) and PostgreSQL operator-only, and admits to port 3001 only root,
  the operator and the officers' Linux users (`--port-user 3001:ss-<id>` for
  the rear admiral and each captain; crew run as their captain). The fleet's
  other service users and containers cannot reach it. The audit fails if the
  agent port is open to every local user, is 3000 or 5432, or answers the
  development sign-in route; it still fails if port 3000 is open to the
  agents.
- **OpenCode officers.** With `api.agentUrl` set, each officer's engine
  configuration (`/etc/subspace-fleet/opencode-<id>.json`) gets a remote MCP
  server `subspace` at `<agentUrl>/mcp` with the header
  `X-Subspace-Agent: <the officer's IRC account>`, which the API resolves to
  the officer's agent record by IRC nick. The engine's permissions, and the
  stored grants of a pinned root, gain `{"action": "subspace_*", "resource":
  "*", "effect": "allow"}`. Crew sessions run on their captain's server, so
  they share its MCP server and act as the captain, naming themselves with
  `relayedCrew` on each write.
- **Claude Agent SDK officers** get the same server through Stargate's
  `backend.mcpServers`, with a `headersHelper` that runs
  `/opt/subspace-fleet/lib/runtime.py agent-header <account>`, since that
  backend takes header values only from a helper. Stargate permits every tool
  of a configured server itself (`mcp__subspace`), and `allowedTools` holds
  built-in tools only, so it is left as configured. That backend loads no
  skill files, so the `subspace-tracker` skill's text is appended to the
  officer's system prompt instead.
- **Skills.** Each officer also receives the generic `subspace-tracker` skill
  in `~/.config/opencode/skills/`, the same file as
  `agent-skills/opencode/subspace-tracker/SKILL.md`, which the host installer
  now copies to the VM with the rest of the payload. With `api.agentUrl` set, the
  installer and the configuration check both stop, naming that file, when the
  payload lacks it. It covers both ways in
  and the API's rules for issues, trackers, decisions and the rest.

The agent listener trusts its network as development sign-in does, minus
administrator access: anyone who can reach port 3001 on the VM, which the
lockdown limits to root, the operator and the officers' users, can act as any
registered agent of the organisation, so agents can act as each other. It
serves no sign-in route and no administrator route or MCP tool, it never
resolves a person, and it refuses browser requests (an `Origin` header) and
any host other than loopback. A further fleet installed with `--api-target` gets no
agent listener (INSTALL.md, "One fleet or several").

What is not verified yet: the OpenCode release the fleet pins has not been
checked for the `mcp.servers.<name>.headers` field, and Stargate's curated
crew permissions allow only listed MCP prefixes, so crew may not be able to
call `subspace_*` tools until Stargate allows them.

## AgentsView session history

Guided single-host installs keep an `agentsview` database on the same
PostgreSQL instance as Ergo's `ergo_history`. AgentsView keeps its local
SQLite archive for ingestion and pushes existing and new sessions to
PostgreSQL. The operator's viewer stays on its existing port. A separate
loopback listener provides officers with fleet-wide history through the
`session_history` tools and the `fleet-session-history` skill. OpenCode and
Claude Agent SDK officers can search recorded messages from every officer,
including OpenCode crew sessions.

The viewer's publisher connects with its own PostgreSQL role. The officer
listener runs under a separate Linux account and uses a PostgreSQL role
granted only CONNECT to the database, USAGE on the archive schema and SELECT
on its tables. The listener checks the role's privileges at startup and
opens its connections in PostgreSQL read-only mode. Officers
receive neither database credential. The firewall grants their Linux UIDs
access to the officer listener only. The reader port defaults to 8086 and
can be set with `agentsview.historyPort` in `fleet.json`.

### A shared IRC database server

On a fleet using remote IRC, provision `agentsview` on the PostgreSQL
instance used by the IRC service. The fleet VM needs a private route to a
PostgreSQL listener that serves TLS with a certificate for the hostname in
both URLs. If `irc-server` installed the database, its PostgreSQL is
container-local by default. Configure a private TLS listener restricted
to the fleet VMs before pointing their AgentsView services at it.

Use two new logins. The publisher
owns the dedicated database and its `agentsview` schema. The reader needs
the schema and table grants before the installer starts, including default
SELECT privileges on future publisher tables. For example, after creating
those logins and the dedicated database:

```sql
REVOKE CONNECT, TEMPORARY ON DATABASE agentsview FROM PUBLIC;
GRANT CONNECT ON DATABASE agentsview TO agentsview_reader;
-- Connect to the agentsview database before running the remaining statements.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA IF NOT EXISTS agentsview AUTHORIZATION agentsview;
GRANT USAGE ON SCHEMA agentsview TO agentsview_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA agentsview TO agentsview_reader;
ALTER DEFAULT PRIVILEGES FOR ROLE agentsview IN SCHEMA agentsview
  GRANT SELECT ON TABLES TO agentsview_reader;
```

If you administer the built-in function grants, also revoke large-object
creation from PUBLIC in this database and keep it available to the publisher:

```sql
REVOKE EXECUTE ON FUNCTION pg_catalog.lo_creat(integer), pg_catalog.lo_create(oid),
  pg_catalog.lo_from_bytea(oid, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pg_catalog.lo_creat(integer), pg_catalog.lo_create(oid),
  pg_catalog.lo_from_bytea(oid, bytea) TO agentsview;
```

Some hosted services manage the built-in privileges. The officer listener
still starts every PostgreSQL connection in read-only mode. It exposes
history queries to officers and keeps its login within the service.

Save one URL per private file, each targeting the `agentsview` database with
`sslmode=verify-full`. For a private CA, install its certificate in the
VM's system trust store so both services can verify the server. Supply the
files on an initial install or a rerun:

```sh
./install.sh install --target example-fleet \
  --agentsview-database-url-file /path/to/private/agentsview-writer-url \
  --agentsview-reader-url-file /path/to/private/agentsview-reader-url
```

The host wrapper sends the files over SSH on standard input. Use separate databases such as `agentsview_example_fleet` for independent
fleets sharing one PostgreSQL server. When running
`subspace-setup` directly, pass the same options with absolute paths to
root-owned files on the VM. Standalone fleet installs can put
`agentsviewDatabaseUrl` and `agentsviewReaderUrl` in the private secrets
JSON. Guided installs that use SQLite for IRC or remote IRC without a
PostgreSQL URL pair keep the operator's local AgentsView viewer. Officer
history tools become available when both PostgreSQL credentials are supplied.

For a rollout, confirm the publisher has backfilled the existing archive
and search for a known session from each officer. Check the status of
`subspace-fleet-view.service` and `subspace-fleet-view-reader.service`. An
officer can ask `session_history` to find an issue key or phrase from another
officer's recorded session. Repeating setup reuses the database and archive. The officer listener retries
while the publisher creates its first tables. The local archive and Claude
transcript snapshots are retained when history tools are disabled.

### Semantic search

Keyword search is available as soon as the first push completes. Semantic
and hybrid search require pgvector 0.8 or later and an embedding recipe.
The PostgreSQL image bundled with the installer does not include pgvector.
On a server with pgvector available, have the database operator enable
`vector` in the dedicated `agentsview` database. Configure the `[vector]`
and embedding sections in the fleet viewer's
`/var/lib/subspace-fleet/view/config.toml`, set `agentsview.embed: true`
in `fleet.json` and rerun the installer. Both services use the same recipe. After the first vector push, restart the
officer reader service to load the new index.
Only configure an embeddings endpoint approved to receive the fleet's
transcripts. Refer to the
[AgentsView semantic search documentation](https://www.agentsview.io/docs/semantic-search/#postgresql)
for recipe settings and indexing status.

## The web app

The Subspace API on the fleet VM also serves the browser
[web app](../subspace-web/README.md), at the address the operator already
uses for the API: `http://127.0.0.1:3000/` through the SSH tunnel, or
`https://<private name>/` with [direct private access](../docs/private-access.md#an-existing-private-network).
It is the API's own origin, so it needs no port, proxy or firewall rule of its
own, and it signs in with the API's own providers: development sign-in through
the loopback tunnel, and WorkOS, Entra or
[workstation pairing](../subspace-api/README.md#workstation-pairing) on the
private network.

The host installers send `subspace-web/` with the payload. Setup copies it to
`/opt/subspace/subspace-web`, beside the API's Compose files in
`/opt/subspace/api`, and the API image build installs its packages from the
npm registry, so setup checks outbound HTTPS to `registry.npmjs.org` first.

## An existing PostgreSQL

`subspace-setup` normally runs the Subspace API on the fleet VM with a
PostgreSQL container of its own. To keep the tracker on a PostgreSQL server
that already exists, such as a managed one, put its URL in a file only root
can read and give setup the file:

```sh
sudo install -m 600 /dev/null /root/fleet/database-url
sudoedit /root/fleet/database-url
# postgresql://subspace:password@db.example.com:5432/subspace?sslmode=verify-full
sudo subspace-setup --database-url-file /root/fleet/database-url --dry-run
sudo subspace-setup --database-url-file /root/fleet/database-url --migrate
```

From your machine, `./install.sh --remote USER@HOST --database-url-file FILE`
(or `install.ps1` with the same options) takes a local file that is private to
you (`chmod 600`), copies it over SSH to `/root/fleet/database-url` as root's
and passes it on. `--database-ca-file FILE` and `--migrate` work the same way.
A `--dry-run` leaves the installed fleet as it is: the host installers copy
the installer and these files to `/root/subspace-setup-dry-run`, run setup
from there and remove it, and `subspace-setup --dry-run` works on a private
copy of `/root/fleet`, so `/opt/subspace/bootstrap`, the `subspace-setup`
command, the saved answers, the database URL file and every other input stay
as the last real run left them. The one exception is a VM without
`python3`, `git`, `curl` or `nftables`: setup installs those first, saying
so, because it cannot run without them.

- **No database on the VM.** The Compose project's `postgres` service moves
  to a profile nothing starts, so there is no PostgreSQL container, no
  database volume and no lockdown rule for port 5432. The API and its agent
  listener are published on loopback as before (`127.0.0.1:3000`, and
  `127.0.0.1:3001` with the lockdown rule that admits only root, the operator
  and the officers; see [The API's agent listener](#the-apis-agent-listener)).
- **The URL stays private.** The file must be a regular file owned by root
  with mode `0600`, holding one `postgresql://` URL on one line that names the
  server's host and the database; percent-encode special characters in the
  user name and password (a single quote is refused). Setup reads it on every
  run and writes it only to the root-only `/root/fleet/api.env`, single-quoted,
  from which Compose sets the API container's `DATABASE_URL`. It never appears
  in a command line, the Compose files under `/opt/subspace/api`,
  `answers.json`, the summary or setup's output: `--dry-run` and every error
  name the file, not what it holds. As with any container's environment, root
  and members of the `docker` group can read it with `docker inspect`.
- **IRC history.** Local Ergo keeps its history in its own SQLite file on the
  VM. Setup creates no `ergo` role or database on the existing server.
- **No demo data.** `--demo` and `subspace-setup demo` are refused: demo data
  never goes into a database the installer did not create.
- `--database-url-file` runs the API on this VM, so it cannot be combined with
  `--no-api` or, on the host, `--api-target`. On a fleet set up with
  `--no-api`, it turns the API back on.
- **The dry run checks the database, read-only.** `--dry-run` connects with
  the URL as the API will, TLS and `--database-ca-file` included, in a
  read-only session, and prints what it finds: whether it connected and over
  TLS, how many of this API's migrations the database lacks, and whether the
  admin (`--admin-email` in the development `--organisation`) is already an
  administrator there, or the database has no organisation yet. It stops
  when the real run would: no connection, missing migrations without
  `--migrate`, or an admin who is not there or not an administrator.

### Migrations

Decision assignment and withdrawal need the updated API schema and agent
skill. Use the same installer release for both. With an installer-managed
database, setup installs the API and refreshes the fleet's tracker skill.
For an existing PostgreSQL database, use the migration check and opt in
to the migration for the upgrade as described below. An externally hosted
API needs its matching release before officers use the new tools.

The API's image migrates its database every time it starts. Against an
existing PostgreSQL the API container starts without migrating
(`bun src/main.ts`), and setup takes migrations as a separate step on every
run, in one-off API containers that publish no port:

1. `bun scripts/migrate.ts --check` reads Drizzle's migration history,
   `drizzle.__drizzle_migrations`, and changes nothing.
2. If the database lacks any of the API's migrations, an empty database
   included, setup stops before the API starts, unless this run has
   `--migrate`. Before writing the schema, setup stops the old API service
   and verifies the container is stopped and neither API port, including the
   loopback agent listener, is listening. If it cannot verify that, it
   refuses to migrate. It also checks the target PostgreSQL for other client
   sessions before schema writes. If any remain it reports their application
   names, addresses and start times when visible, and refuses. This does not
   prevent anyone connecting after the check: every API instance on every
   host must stay stopped until migration completes. Then setup applies
   migrations in one transaction, under the API's
   migration lock, and starts the API only if they succeed. A failed
   migration is rolled back. After the transaction commits, the API's
   migration step also gives every person without a username one, in short
   transactions of their own; it fills in only missing usernames, and a rerun
   finishes an interrupted one.

If the PostgreSQL lock retry budget expires, let readers, backups or vacuum
finish and rerun setup with `--migrate`. Setup leaves the old API stopped;
do not change role privileges for lock contention.

`--migrate` applies to that run only. An upgrade whose API brings new
migrations stops at the check until you back the database up and run setup
again with `--migrate`. Before either step, setup has the fleet installer
check the fleet's configuration, credentials and pinned sessions, as a dry
run does, so a run the installer would refuse, such as one missing a Slack
token, stops before it changes the API or migrates anything.

**Privileges.** The role in the URL needs, to migrate: `CREATE` on the
database, because Drizzle creates its own `drizzle` schema for the history
table; `CREATE` on the `public` schema, which PostgreSQL 15 and later no
longer grant to everyone; and ownership of the API's tables, to alter them.
The database's owner has all three. To run without migrating it needs
`CONNECT`, `USAGE` on the `public` and `drizzle` schemas, `SELECT`, `INSERT`,
`UPDATE` and `DELETE` on the API's tables, `USAGE` and `SELECT` on their
sequences, and `SELECT` on `drizzle.__drizzle_migrations`. To keep the
running role that narrow, put the owner's URL in the file for a `--migrate`
run, then the narrow role's URL for the others, and have the owner grant the
narrow role access to new tables with `ALTER DEFAULT PRIVILEGES`.

### TLS and reaching the server

Setup passes the URL through unchanged. The API's PostgreSQL driver
(`@effect/sql-pg`) reads its `sslmode`:

| `sslmode` | Connection |
| --- | --- |
| `verify-full`, `verify-ca`, `require` | TLS, checking the certificate chain and the host name for all three (stricter than libpq's `require`). |
| `prefer`, `allow` | TLS, checked, when the server offers it, else unencrypted. |
| `disable`, or none | Unencrypted. |

Setup warns unless the URL asks for TLS. The driver ignores `sslrootcert`,
`sslcert` and `sslkey`, so client certificates are not supported. When the
server's certificate comes from a CA the VM does not trust, pass
`--database-ca-file /absolute/path/ca.pem`: setup copies it to
`/opt/subspace/database-ca.pem` (mode `0644`: a CA certificate is public),
mounts it read-only into the API container at
`/etc/subspace/database-ca.pem` and adds it to the CAs the API trusts with
`NODE_EXTRA_CA_CERTS`. A changed certificate recreates the API container;
`--database-ca-file ''` removes it.

The VM must reach the server: allow the VM's address in the server's
firewall, and its outbound route to the server's port. The lockdown does not
limit outbound connections, from the API or from anyone else on the VM.

### An existing organisation

Setup still acts through the API's development sign-in, which reaches only
development organisations (`dev:<organisation>`), never WorkOS, Entra or pairing
ones. In an existing database it signs in only as someone already there: it
mints tokens with `DEV_TOKEN_EXISTING_ONLY=true`, so `auth:dev` refuses an
`--organisation` or `--admin-email` that is not already in the database instead
of creating it, and setup then stops unless the admin is an administrator of
that organisation, before it writes anything. The one exception is a database
with no organisation at all, a new tracker: the first sign-in creates the
organisation, the admin as its administrator, its default `local` fleet and its
`Local workspace` initiative, as on the API's own PostgreSQL.

As that administrator, setup then creates or updates, as
[Subspace API registration](#subspace-api-registration) describes:

- **the fleet** with this fleet's slug, its IRC endpoint, standard channels,
  `vmHost` (setup's `--vm-host`, which the host installers set to the
  `--remote` host) and Fleet API address. Its rear admiral and captains come
  from the agent records below: the `fleets` table's own `rear_admiral_name`
  column is a legacy one the API no longer fills. A fleet the organisation already has under
  that slug is taken over and brought in step, so give a new fleet a slug of
  its own;
- **one ship per captain**, and **an agent record** for the rear admiral and
  for each captain. A captain dropped from the roster has its record
  deactivated. The rear admiral's name and every IRC nick must be unused in
  the organisation; registration stops otherwise, possibly after creating
  the fleet's record, and a run with a new name completes it;
- **the fleet's initiative**, the one `--initiative` names, else found by the
  ID setup saved, while it belongs to no fleet or to this one, or by the
  fleet's name among initiatives that belong to no fleet or to this one, else
  created with the admin as owner and member, and assigned to the fleet (see
  "Who owns the fleet's work" under
  [Subspace API registration](#subspace-api-registration)).

It leaves everything else alone: it creates no organisation or person and
changes no one's role, and it does not touch other fleets, ships, agents,
initiatives, issues or any other record, but for an initiative `--initiative`
adopts from another fleet. With agent dispatch on, the rear
admiral's token is minted for its existing agent record. Only a `--migrate`
run changes more: the schema, and the usernames of people who had none.

The API on the VM keeps development sign-in on, on port 3000, which only root
and the operator can reach. Its sign-in route can still create development
organisations and people in the database for anyone who reaches it. If the
database's people use production sign-in (WorkOS, Entra or pairing),
configure that in `/root/fleet/api.env` and set `ENABLE_DEV_AUTH=false`;
setup then leaves the registration to you, as it does on its own PostgreSQL.

### Upgrade, switching and uninstall

- **Upgrades keep the setting.** Setup saves the file's path in
  `answers.json` and reads the file on every run, so later runs of setup or
  of the host installer need no option. To change the URL, edit the file (or
  pass the host option again) and run setup; Compose recreates the API with
  the new value.
- **No switching.** Setup refuses `--database-url-file` on a VM whose API has
  already run with its own PostgreSQL: the tracker stays in that container's
  `subspace-api_subspace_postgres` volume, and setup does not move it. Restore
  a dump of it on the server and set up a fresh VM. Nor is there a way back to
  a PostgreSQL on the VM: `--database-url-file ''` is refused, and a run in
  the API's own mode never keeps a `DATABASE_URL` in `api.env`.
- **Nothing drops the database.** `--no-api` stops the API's containers and
  keeps the setting for when the API returns. The fleet installer's
  `uninstall` never runs Compose or connects to a database, and neither
  setup nor the fleet installer drops, truncates or deletes anything in an
  existing database. Deleting the VM leaves the database as it is; revoke the
  VM's role or change its password when you retire it.

What is verified: the start-up, the migration check and `--migrate`, a
failed migration's rollback, a runtime role with only the privileges above,
sign-in and registration in an empty and in an existing organisation, the
refusals for an unknown organisation or person, and TLS with
`sslmode=verify-full` and a private CA (refused without `--database-ca-file`),
all in Docker against a throwaway PostgreSQL 17. It has not run on a fleet VM
or against a managed PostgreSQL service.

## A hosted Subspace API

A fleet can use a Subspace API on another host, such as one an organisation
runs for several fleets, instead of one on its VM. The fleet then runs no API
container, PostgreSQL or agent listener and keeps no administrator token: the
API's administrators create the fleet there and issue it a one-time
**enrolment token** (`POST /api/v1/fleets/<fleet>/enrolment-tokens`, a
`senr1.…` value; see the API README's
[enrolment](../subspace-api/README.md#enrolment)), and Stargate does the
rest, as its `docs/subspace-agents.md` describes: it keeps one key and
certificate per officer, enrols each with the token, and signs each
officer's requests to the API with that officer's key. The API needs
`AGENT_TOKEN_AUDIENCE` set to its public origin.

```sh
sudo install -m 600 /dev/null /root/fleet/enrolment-token
sudoedit /root/fleet/enrolment-token          # senr1.…
sudo subspace-setup --api-url https://subspace.example.com \
  --api-enrolment-token-file /root/fleet/enrolment-token \
  --stargate-ref <commit at or after 5630a5c> --dry-run
```

From your machine, `./install.sh --api-url URL --api-enrolment-token-file FILE`
(or `install.ps1` with the same options) copies a file that is private to you
(`chmod 600`) to the VM for that run only and removes it afterwards, however
the run ends.

- **Options.** `--api-url` is the API's HTTPS origin, kept on later runs. It
  excludes `--database-url-file`, `--database-ca-file`, `--migrate`, `--demo`
  and, on the host, `--api-target`. There is no way
  back to an API on the VM. A fleet whose tracker is in an API on its VM, with
  its own PostgreSQL or an existing one, switches only with
  `--switch-to-hosted-api`, which leaves that tracker behind. The token file
  must be owned by root with mode `0600` and is never printed; setup keeps the
  token in `/root/fleet/fleet.secrets/subspace-enrolment-token` for the fleet
  installer, so later runs need no token.
- **Stargate compatibility.** The default release has both the
  `subspaceAgents` section and the usage guard. If you supply a custom pin,
  setup checks that it has the API bridge and, when enabled, the usage guard
  before saving the configuration. Hosted `--agent-dispatch` also requires a
  pin that supports signed assignment requests.
- **Checks.** Before setup saves anything, every run, the dry run included,
  checks that the API answers `GET /health` and, when the run is given a
  token, checks it by posting an empty enrolment: the API refuses that for
  its body (400) only once the token is valid, which means the token's fleet
  exists, and it uses none of the token's uses. An expired, revoked or
  unknown token is reported with the API's reason. Neither request follows a
  redirect: the token goes only to the origin given. A refused run, a refused
  `--switch-to-hosted-api` included, leaves the fleet's answers and secrets
  as they were.
- **Later runs.** A run without `--api-enrolment-token-file` checks no
  token: tokens last an hour by default and a week at most, and officers
  already enrolled need none. Stargate reads the stored token only to enrol
  an officer with no enrolment yet, in the background, so an expired one
  only logs that officer's failure and never stops the gateway. The stored
  token stays (root-only, and the gateway user's copy mode `0600`) until a
  new one replaces it. To add an officer or replace a key, ask for a fresh
  token and pass it.
- **Names.** Officers enrol under the names [registration](#subspace-api-registration)
  uses: with plain names each by its ID, which is also its IRC nick (with
  fleet-prefixed ones, the rear admiral by its name and a captain by its
  IRC account), a captain with its name as its ship, and each with its
  model. Before anything is registered, setup asks the API what enrolling
  each officer would do with `POST /api/v1/agents/enrol/check` and the
  token, and stops at a name another agent or person holds, naming the
  agent and fleet ([Officer names](#officer-names)). Enrolment itself
  refuses such a name (409) too.

What the fleet installer renders, with `api.enrolment` set:

- In the gateway that runs as the gateway user, Stargate's `subspaceAgents`
  section: the API's origin, the token file
  (`/var/lib/subspace-fleet/gateway/subspace-enrolment-token`, the gateway
  user's, mode `0600`) and one entry per officer with its socket,
  `/run/subspace-fleet/agents/<officer-id>/api.sock`. Stargate enrols the
  officers in the background each time the gateway starts; an officer
  already enrolled with its key is left alone.
- Each socket's directory, mode `2750`, owned by the gateway user with the
  officer's engine group (`ss-<officer-id>`), under parents with mode `0711`.
  `/run` is emptied at boot, so `/etc/tmpfiles.d/subspace-fleet-agents.conf`
  makes them again before the gateway starts.
- For an OpenCode officer, a local MCP server named `subspace` that runs
  Stargate's bridge, `bun <stargate>/src/main.ts subspace mcp --socket
  <socket>`, as the engine's own user. A Claude Agent SDK officer, in its own
  gateway process, gets the same command as a stdio server. Neither holds a
  credential or names itself with a header.
- The `subspace_*` tool grant, the API skill, and a section in each officer's
  instructions on making REST calls with `subspace-request /api/v1/...`
  (`--method` and `--input FILE` for a body). That command,
  `/opt/subspace-fleet/bin/subspace-request`, runs Stargate's
  `subspace request` on the socket of the officer whose Linux user runs it,
  so its name stays the same when Stargate's checkout changes, and crew act
  as their captain, as through its MCP server. Every OpenCode officer's
  policy allows it (`{"action": "shell", "resource": "subspace-request *",
  "effect": "allow"}`), the rear admiral's included. The installer puts that
  rule after the starter policy and before the operator's own rules, an
  explicit `harness.permissions` or `harness.extraPermissions`, so any of
  them that matches the command decides, a deny of `subspace-*` or `*`
  included. A hand-written `harness.permissions` that denies by default
  therefore has to allow `subspace-request *` itself.
- Nothing of the agent listener: no `X-Subspace-Agent` header, no
  `agent-header` helper and no `AGENT_PORT`. `subspace-fleetctl register`
  registers nothing, since the API's administrators keep the fleet's records.

With the fleet installer alone, set `api` to
`{"url": "https://subspace.example.com", "enrolment": true}`, `stargate.ref`
to a commit that supports `subspaceAgents`, leave `apiToken` out of the secrets
file, and put the token in the secrets directory as
`subspace-enrolment-token`. The gateway user must reach the API's port (the
lockdown limits only this VM's loopback ports).

What is verified: the rendered files and refusals in the installer's tests,
and the token check against the merged API in a throwaway PostgreSQL. No
hosted API was available, so enrolment, the signing proxy and a harness
calling the tools through the bridge have not run against one.

### Managed IRC permissions

Signed enrolment authenticates officers. It does not grant anyone permission
to send them IRC requests. The installer requires a compatible external API for
[managed IRC grants](../subspace-api/docs/fleet-access.md#managed-irc)
and requires account lists for Stargate versions without managed grants. Although the API source
includes the grant endpoint, installer policy still excludes the bundled API.
The installer refuses `irc.permissionSource: "subspace"` on loopback port 3000
or with a gateway checkout without `fleetPolicy.permissionSource`. It never switches
a managed fleet to a local list on failure.

Use this option only with an external API that serves signed fleet IRC grants
and a compatible shared OpenCode gateway. The installer checks the gateway
source, but cannot verify the external service from its URL. Set
`api.enrolment` to `true`, omit `irc.allowedAccounts` and use a registered
remote IRC server whose host, port and TLS settings match the gateway.
The server must reserve account names for their authenticated owners.

Before enabling this mode, verify the following with the external provider.

- Only the authenticated account with a current grant for the requested
  action, fleet and project may make that request. A nickname, channel
  membership or a grant in another project gives no authority. An officer
  account cannot act as a human operator.
- Reject new requests from unregistered accounts and after revocation.
  Reject them when grants are missing, stale or unreadable. The installer
  supplies no fallback human, agent or peer account lists.
- Keep the [channel wake rules](#channels) and officer capabilities separate
  from account grants. The rear admiral can read code. Captains can also
  implement changes in their assigned checkouts. IRC access alone does
  not grant host operator rights or access to the Engineer.

If the installation includes a Teams stakeholder registration, provide signed
`projectChatAccess` for the enrolled conversations and omit `users`.
Guided rebuilds preserve the installed IRC permission source. Use the fleet
installer with an explicit configuration to change that source. To remove an
installed signed Teams registration through guided setup, set `stakeholders.teams`
to `null` in the saved inputs.

## Usage guard

The installer enables the guard for Claude and Codex. It asks each captain
in its own ship channel to stand down extra crew of the affected provider
at **20% remaining**. At **10% remaining**, Stargate refuses new starts and
resumptions of that kind. Active crew can finish or checkpoint and push.
The rear admiral posts the notices and reports verified recovery.

An existing fleet picks this up on upgrade to a Stargate release that
supports the guard. When a saved Stargate pin is older, re-run
`subspace-setup --stargate-ref latest` or update `stargate.ref` in a
hand-written `fleet.json`. The dry run and final summary name the sender and
both providers' limits. To change them, pass
`--usage-guard-warning 30 --usage-guard-cutoff codex=18` when re-running
setup. Use `--no-usage-guard` to turn it off and `--usage-guard` to turn it
back on. Each limit is an integer from 0 to 99 and each cutoff must be
below its warning.

In a hand-written `fleet.json`, omit `usageGuard` for the defaults or set
individual values:

```json
{
  "usageGuard": {
    "enabled": true,
    "claude": { "warning": 20, "cutoff": 10 },
    "codex": { "warning": 30, "cutoff": 20 }
  }
}
```

The guard uses the fleet's loopback CLIProxyAPI management route. When the
installed Stargate supports `usage collect`, fleets without Slack quota
reports or a paired CLIProxyAPI management panel use a snapshot.
`subspace-fleet-usage-collect.timer` runs the collector once a minute.
On a fleet with the collector, an install, upgrade or restore with systemd
then runs it and waits up to 45 seconds for a run that read the proxy's
account list and published it as a new snapshot file, not only one that
exited cleanly. This does not show that Claude or Codex answered, or that
anyone has signed in. If no run does, it warns that the guard keeps its last
state until a reading works, so it can neither start nor lift a pause; the
install still succeeds. The whole check, its warnings included, ends after at
most a minute. To find the cause, run
`sudo journalctl --namespace=subspace-fleet -u subspace-fleet-usage-collect.service -u subspace-fleet-proxy.service`.
"Could not publish usage snapshot" means the collector could not write its
file; "Usage snapshot published" without a reading means it ran but could not
read the proxy, so look at the proxy's lines. It also looks like that when the
proxy has more than 10 accounts to read, which Stargate does not read at all;
the proxy's lines then say nothing. With the collector, Stargate
needs `/var/lib/subspace-fleet/usage-guard/quota.json` to be a regular file
with a single link, where v0.57.0 followed a symbolic link. It also refuses
the file if any directory above it, from `/` down, is a symbolic link (such
as `/var/lib` moved to another disk), is writable by its group or by everyone,
or is owned by anyone but root or the gateway's user. The same check warns
once, about the first of these paths that breaks the rule. The gateway then
logs "Usage guard could not update its quota policy", which
`sudo journalctl --namespace=subspace-fleet -u subspace-fleet-gateway.service`
shows.
The installer pins and installs the Stargate code as root. The collector
runs as the proxy UID, which owns the OAuth
files. CLIProxyAPI offers no scoped management key. The proxy user owns
the collector configuration and key files, both with mode `0600`. Hiding
the proxy's auth directory is defence in depth within the proxy's own
trust boundary. The management API can still return OAuth files to the
collector.
The collector publishes a quota snapshot under
`/run/subspace-fleet-usage/`. The gateway reads snapshots owned by the proxy
user and accepts readings up to two minutes old. It keeps the crew policy
in its existing, separate state file.

Each snapshot install generates a fresh random management key for
CLIProxyAPI and the collector. The installer keeps it within the proxy's
trust boundary. It stages both configurations, stops collection before
replacing them, then restarts CLIProxyAPI and the collector timer together.

On an existing systemd fleet without the Chief Engineer, a successful
`--no-systemd` run leaves the new proxy and collector configuration staged
(see [Quick start](#quick-start) for when `--no-systemd` is refused). To
activate it manually,
reload the unit definitions, apply the staged files, and restart the
firewall, proxy, collector timer and gateway in one operation. This loads
the collector's firewall rule and switches the gateway to snapshots when
upgrading from direct polling.

```sh
sudo flock /run/lock/subspace-fleet.lock bash -e <<'SH'
systemctl daemon-reload
systemctl enable subspace-fleet-usage-collect.timer
/opt/subspace-fleet/lib/runtime.py activate-proxy
systemctl restart subspace-fleet-firewall.service subspace-fleet-proxy.service \
  subspace-fleet-usage-collect.timer subspace-fleet-gateway.service
SH
```

Checkout maintenance waits for a successful systemd-enabled installer run
to clear the pending install marker.

After CLIProxyAPI restarts with a replacement key, operators may delete
earlier copies from gateway and officer homes.

Fleets with Slack quota reports, a paired CLIProxyAPI management panel or a
Stargate revision without `usage collect` keep direct quota polling from the
gateway. A direct run uses the management key supplied in the secrets
directory. For the guard alone, the installer generates a key if the run has
no supplied or retained key. The crew plugin reads the verified policy in
either mode.
A provider with no valid reading is reported in the gateway journal.
The installer keeps the guard off for a Claude Agent SDK rear admiral
because its tools run as the gateway user. An OpenCode rear admiral uses
a separate gateway account.
See [Stargate's usage guide](https://github.com/aiconsultancy/stargate/blob/v0.46.0/docs/usage.md#fleet-usage-guard).


## Production monitoring

Production monitoring is off unless configured. It runs outbound queries from
Stargate for Sentry issues, Application Insights requests, Supabase API
gateway logs, and Datadog logs. The setup prompt accepts a JSON watch file.
A non-interactive setup supplies the equivalent flags on the fleet VM.

```bash
sudo subspace-setup --incident-monitoring-config /etc/example/watches.json \
  --incident-monitoring-secrets /etc/example/monitoring-secrets.json
```

Set `--stargate-ref` to a compatible revision until the release you use includes
incident monitoring. The credential file must be root-owned, mode `0600`.
It is a JSON object mapping the configured `STARGATE_MONITOR_…` variable names
to their values. Only the Stargate gateway receives these variables. Keep the
file on the VM for setup reruns, and keep it out of the deployment repository.

Use the Stargate watch format without the Subspace connection fields. The
installer supplies the fleet and rear admiral signing socket from the fleet
configuration. Here is a minimal `watches.json` with one watch.

```json
[
  {
    "id": "website-sentry",
    "mode": "file-only",
    "service": "website",
    "environment": "production",
    "source": {
      "type": "sentry",
      "organization": "example-org",
      "project": "example-web",
      "tokenEnv": "STARGATE_MONITOR_SENTRY_TOKEN"
    },
    "subspace": {
      "projectId": "00000000-0000-4000-8000-000000000001",
      "tracker": "WEB-1"
    }
  }
]
```

The tracker must exist in the configured project. Filing needs signed officer
access and a Subspace API with idempotent issue creation. Monitoring on an
installed fleet needs an OpenCode rear admiral to keep provider credentials
separate from agent tools. Observe mode needs only the provider connection
and omits the `subspace` object. For any setup
using a trusted local provider module, install its source at the configured
absolute VM path with read access for the Stargate service user. Follow
[Stargate's incident monitoring guide](https://github.com/aiconsultancy/stargate/blob/main/docs/incident-monitoring.md)
for the Application Insights, Supabase and Datadog fields and the module contract.

Inspect the issues filed under the tracker before enabling dispatch. Test that
repeated observation of the same group produces one issue, then change that
watch's `mode` to `dispatch` and rerun setup with `--incident-monitoring-config FILE`,
`--agent-dispatch`, and `--ready-for-agents-offers`. New incidents qualify for existing captain offers when the
project belongs to the fleet. The watch keeps older file-only issues in
triage. To switch monitoring off, pass `--incident-monitoring-config off`.

For a hand-written `fleet.json`, put the array under `incidentMonitoring`.
Put the credentials map under `incidentMonitoringEnv` in the private fleet
secrets file.


## Agent dispatch

Stargate's dispatcher runs in the rear admiral's gateway and hands out
Subspace issues: it offers each unassigned issue flagged *Ready for agents*
to the captains in fleet command, one at a time, and asks captains to take
assigned work. See the
[repository README](../README.md#agent-dispatch) for what people see and
[Stargate's guide](https://github.com/aiconsultancy/stargate/blob/v0.46.0/docs/agent-dispatch.md)
for the details. It needs Stargate v0.43.0 or newer and is off by default.
`subspace-setup` asks whether to
switch it on (`--agent-dispatch`); in `fleet.json` it is:

```json
{
  "agentDispatch": {
    "enabled": true,
    "pollIntervalSeconds": 120,
    "answerTimeoutSeconds": 300,
    "retryLadderSeconds": [3600, 10800, 21600, 43200]
  }
}
```

New guided fleets using the bundled Subspace API enable `decisionOutcomeDms`
when they use the bundled IRC server, signed officer access and a compatible
Stargate release and an OpenCode rear admiral. The
rear admiral's gateway signs its requests with its enrolled identity and
sends the recording captain an IRC DM with the reference and outcome. Other
DMs still redirect to the captain's channel. Use `--no-decision-outcome-dms`
to opt out. Existing fleets can opt in with `--decision-outcome-dms` using
the compatible local API. For a remote IRC server, opt in after confirming
it verifies accounts in WHOIS, supports `echo-message` and `message-tags`,
and includes a server `msgid` in the echoed DM. Verify one test delivery.
Run setup with `--decision-outcome-dms` again after changing the remote
IRC connection. With the standalone fleet installer, set
`agentDispatch.decisionOutcomeDms: true` and `api.enrolment: true` in its
inputs and use a compatible API and gateway. Both decisions and
issue dispatch use a single signing socket when decision DMs are on. Remove
`rearAdmiralApiToken` from hand-written inputs when switching to that socket.

The timings are Stargate's defaults and may be left out: the poll interval
(30 to 3,600 seconds), the time each captain has to answer an offer (60 to
3,600 seconds) and the waits between rounds (at most ten, each 60 to
604,800 seconds; `[]` means one round).

With it on, the installer writes Stargate's `agentDispatch` block into the
primary gateway's `/etc/subspace-fleet/stargate.json`: the fleet's slug, the
API at `api.url`, the rear admiral's IRC registration, the fleet's command
channel and the timings. Captains are found in the API's fleet roster by
agent name; an agent named after the captain's member ID or name is mapped to
its IRC account, and any other name must be the IRC account itself.

For a compatible Stargate revision, set `agentDispatch.readyOfferParentId` to
a tracker UUID to offer only its direct children. Set `assignmentRequests` to
`false` to run Ready offers without also waking captains for direct assignments.
For a separately managed fleet registration using signed officer access,
set `agentDispatch.fleet` to the registered slug or UUID if it differs from
the installer slug.

With a Stargate version that supports assignment requests, agent dispatch
asks captains in their ship channels to take Backlog or Todo issues assigned
to them when they have eligible idle crew. Requests repeat after 24 hours
if the work is still waiting and crew are available. Stargate versions with
assignment escalation send at most three requests per assignment. A captain
can reply `Blocked ISSUE: reason` to pause requests and alert the rear admiral.
Use `Resume ISSUE` when the work can proceed. Use
`subspace-setup --no-assignment-requests` or set
`agentDispatch.assignmentRequests` to `false` in `fleet.json` to turn those
requests off while keeping Ready for agents offers enabled.
`assignmentReminderSeconds` sets the reminder interval, from 3,600 to
604,800 seconds. Older Stargate versions keep their existing one-time
command-channel notices.

Use `subspace-setup --agent-dispatch --comment-reply-wake` or set `agentDispatch.commentReplyWake`
to `true` in `fleet.json` to wake the assigned captain when a human replies to
an issue comment. The rear admiral records delivery in its private ledger.
Fleets with Fleet Audit enabled also receive a receipt there.
This setting defaults to off and needs agent dispatch, assignment requests,
and versions of Subspace API and Stargate that support
reply dispatch. Without Fleet Audit the selected Stargate revision must advertise
`commentReplyOptionalAudit`. Use `--no-comment-reply-wake` to disable these wakes.
See the [installer change record](docs/changes/comment-reply-wake/README.md).

Use `--no-ready-for-agents-offers` to run assigned work requests alone.
Enrolled fleets use the rear admiral's existing local signing socket on a
compatible Stargate version. The gateway can make requests as that officer
without a separate token in the installer secrets.

For a fleet with signed officer access, set
`agentDispatch.morningSummary` to `{"scope": "initiative", "timezone": "Europe/London"}`
in the fleet inputs. Use an API and Stargate revision with initiative daily updates.
The installer uses the rear admiral's signing socket. The gateway checks for work
at 08:30 in that time zone and publishes to the initiative's feed. Use the same
time zone on all fleets assigned to a shared initiative so the reporting windows line up.
Leave the setting out or set it to `false` to switch it off. Stargate v0.55.0 and later
post their own Starbase briefing when the setting is absent, so the installer writes
`false` for them when you leave it out.

**Bearer credential for direct API connections.** The dispatcher calls the API as the rear admiral, so
assignments, comments and flag changes are recorded as the rear admiral's.
Give it a bearer token for the rear admiral's own API agent identity, not the
administrator's `apiToken`. The installer registers the rear admiral's agent
record (rank `rearAdmiral`, in this fleet) and each captain's (rank
`captain`) whether or not dispatch is on (see
[Subspace API registration](#subspace-api-registration)); put a token for the
rear admiral's account subject in the secrets file as `rearAdmiralApiToken`.
The token needs no other scope: it is an ordinary member's token
for that agent identity, and the API limits a fleet agent's assignments and
*Ready for agents* changes to its own fleet. The installer passes it to the
gateway only through its private runtime settings, as
`SUBSPACE_DISPATCH_TOKEN`, and never prints it. Stargate reads it when the
gateway starts and has no refresh of its own, so use a long-lived token, or
renew it and re-run the installer. `subspace-setup`, on an API with
development sign-in, registers the agents first and mints the rear admiral's
token for its account subject (by default `<account>@agents.example.com`) on
each run; a development token lasts eight hours. On a fleet set up for
[workstation pairing](#subspace-api-registration), setup mints no token: the
gateway signs dispatch's requests as the rear admiral's enrolled identity,
with or without decision outcome DMs. The gateway's
Linux user must be able to reach the API: `subspace-setup` lets it, and no
agent, through to the API's main port. Agents reach the API only on its agent
listener ([The API's agent listener](#the-apis-agent-listener)).

**Answers.** A captain accepts or declines an offer only with Stargate's
`fleet_answer_offer` tool, which needs a pinned OpenCode root. So with
dispatch on, the installer also:

- pins the rear admiral's root session, as it does for a captain with crew
  ([Captain sessions](#captain-sessions)), and binds only its IRC
  registration to it; Slack and Teams keep their own sessions. Captains name
  that root as their rear admiral, which is how they recognise its offers;
- gives each captain with crew Stargate's `fleetControl` with the rear
  admiral as its `rear_admiral` target, `fleetChannels` so that offers count
  only in fleet command, the fleet plugin in its OpenCode server and
  `fleet_answer_offer` in its policy. The plugin reaches the gateway through
  `/var/lib/subspace-fleet/fleet-control/<captain-id>/fleet.sock`, in a
  directory the gateway owns and only that captain's engine group can enter;
  the gateway keeps its evidence ledger under its own home.

Captains without crew, and `claude-sdk` captains, cannot answer: their offers
time out and go to the next captain, but they are still told about issues
assigned to them. Requests are addressed to one captain's current nick and
answers and status lines are notices, so the usual
[wake rules](#channels) hold: nothing else wakes a captain in fleet command,
and the rear admiral's requests are exempt from the captain's peer turn
limit, though they count towards it.

The installer refuses to switch dispatch on without an `api` registration,
without captains, without a captain with crew, on a `claude-sdk` rear
admiral (its gateway would run as the rear admiral's own user, so its model
could read the token, and it cannot be pinned), without
a signing socket or the rear admiral's own bearer credential (an
administrator's token is refused), and
when a captain's `harness.permissions` has rules that Stargate's fleet tools
reject: an `ask`, or a pattern other than an exact name, `*` or a prefix
followed by `*`, for a rule that could match a fleet tool.

## GitHub Apps per fleet member

Create a GitHub App and installation for the rear admiral and for each
captain that uses GitHub. Crew have no App of their own: they commit and
push from their worktrees as their captain, with the captain's Git identity,
App and token helper. Grant each App access to the configured repositories
and the GitHub permissions its member and, for a captain, its crew need.
Git pushes need Contents write. For captain Apps, grant **Pull requests:
Read and write** so they can open, comment on and review PRs from any author
in the repositories covered by the installation. Grant Issues write for
GitHub issue updates. For existing Apps, check both the registration's
repository permissions and the installation's permissions. An organisation
owner may need to accept a permission update for the installation. See
[Changing GitHub App permissions](https://docs.github.com/en/apps/maintaining-github-apps/modifying-a-github-app-registration#changing-the-permissions-of-a-github-app)
and
[GitHub's installation authentication guide](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation).

Add `githubApp` to that member's fleet entry. The identifiers below are
placeholders. Get the bot's numeric ID using
`gh api 'users/example-agent%5Bbot%5D' --jq .id` with the real app slug.

```json
{
  "githubApp": {
    "appId": 1,
    "installationId": 2,
    "clientId": "your-client-id",
    "botLogin": "example-agent[bot]",
    "botId": 3
  }
}
```

Store the private RSA key in `fleet.secrets/<member-id>/github-app.pem`
beside `fleet.json`, or pass `--secrets-dir DIR`. Set key mode to `0600`
before installing. Dispatch uses the same directory convention and accepts
an optional `secretsDir` path per inventory entry. It transfers the keys in
the same private SSH bundle as the fleet config.

Each enabled rear-admiral or captain Linux user gets
`~/.config/subspace/github-app.json` and `github-app.pem` with mode `0600`. The installer keeps root-only copies
under `/etc/subspace-fleet/github-apps` for upgrades. Git uses the assigned bot
name and noreply email for commits and mints installation tokens for
`https://github.com` credentials. Use HTTPS Git remotes for that helper.
Run `subspace-github gh issue ...`, `subspace-github gh pr ...` or
`subspace-github gh api repos/example/project/issues` from the member's
environment. The wrapper mints a short-lived installation token with the
permissions needed for the requested operation. Issue and PR collaboration
and CI reads are allowed. Raw API calls are limited to selected read-only
repository endpoints. The wrapper rejects administrative commands and flags.
To use it from an operator shell, run
`sudo -H -u ss-ouzel /opt/subspace-fleet/bin/subspace-github gh ...`.

OpenCode captains can post as their App using these commands. Use the
repository's review rules when choosing a review outcome.

```sh
subspace-github gh pr comment 42 --repo example/project --body-file comment.md
subspace-github gh pr review 42 --repo example/project --comment --body-file review.md
```

Git credentials request repository-scoped Contents access. The rear admiral
uses read access. Captain Apps default to write access for pushing feature
branches, which their crew share. Set an App's `contents` to `"read"` for a
read-only installation. The installer provides a Git pre-push hook in managed
checkouts for App users, which the crew worktrees share, and preserves
existing hooks.
The hook blocks deletions and non-fast-forward changes to
`githubPolicy.protectedBranches` (defaults to `main`, `master` and
`release/*`). A repository-level `core.hooksPath` takes precedence.
Enforce the same protections in GitHub rulesets, omit the Apps from bypass
lists, and grant the Apps only the repository permissions they need. Agents
hold their own App keys, so GitHub must enforce the operation limits for
requests outside the wrapper. See [GitHub rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets).

Optional SSH signing uses the separate public key configured in
`git.signingKey`. GitHub App installation tokens authenticate pushes and API
requests. GitHub signs bot commits made through its API when the request
uses the app identity without custom author, committer or signature data.
See [GitHub's bot signature verification rules](https://docs.github.com/en/authentication/managing-commit-signature-verification/about-commit-signature-verification).
Rotate or revoke a retired member's App key from the App settings.

### Signed crew publication

For delegate captains with a Contents write GitHub App, opt in per
repository in `fleet.json`:

```json
{
  "githubPolicy": {
    "crewSignedPublicationRepositories": ["example/project"]
  }
}
```

Select a Stargate revision that supports `stargate_crew_publish` through the
combined crew and GitHub publication plugin. The installer checks the
revision before applying the setting and loads the combined plugin for
enabled captains. The list is empty by default. In selected repositories,
the installed Git credential helper supplies Contents read. Other
repositories keep their existing Git credentials. The captain still opens
pull requests through the configured GitHub tool.

The captain sets `publicationBranch` to the exact feature branch in the
crew assignment and tells the worker to use `stargate_crew_publish`. In its
assigned worktree, the worker checks out that branch, runs the repository
checks and stages the intended files. It calls the tool with a `headline`
and optional `body`. For an initial publication, it can set
`createBranch: true` to create the branch at its current HEAD. For an existing branch, the remote head must match the
local HEAD. The tool publishes one GitHub-signed commit from the staged
changes. It supports ordinary files up to 8 MiB total, including binary
contents. Executable files, file mode changes, links and submodules need
another authorised publication route.

The tool returns the branch, previous HEAD and new signed commit SHA. Fetch
the branch and verify the returned SHA and changes before using
`git reset --soft SHA` to advance local HEAD. The index and working files
remain available for inspection. If the operation is unconfirmed, inspect
the remote branch before retrying. A new remote branch may already exist
without the commit.

The tool uses the OpenCode session identity and saved task grant. Crew and
captain still share a Linux user and App key. Enforce protected branches and
commit signatures with GitHub rulesets that give the App no bypass.

### Captain pull request merges

Ask the operator before enabling merges. Pass
`--captain-merge-repositories example/project[,example/library]` to
`install.sh` or `subspace-setup`. Setup saves this list as
`githubPolicy.captainMergeRepositories` in the fleet definition. The default
is an empty list. Pass `--captain-merge-repositories none` to turn it off.
Use the GitHub owner and repository names from the fleet's repository URLs.

For one named target branch, put the repository and branch in
`githubPolicy.captainMergeTargets`, for example `{"example/project": "integration"}`.
Use a literal branch name. A repository can appear in only one of the two
settings. A named target needs a Stargate adapter that supports `mergeTarget`.
Older adapters leave this merge unavailable. The legacy `subspace-github gh pr
merge` command is unavailable for named targets.

From the root of their own checkout of an enabled repository, a captain with
a Contents write GitHub App can run:

```sh
subspace-github-officer merge --repo REPOSITORY_KEY --pr NUMBER --expected-head FULL_SHA --directory "$PWD"
```

Claude captains use the same operation through `github_officer.operate`.
Who may merge what depends on the installed Stargate:

- **v0.58.0 and later**: a captain may merge only another registered
  captain's pull request, or one from a trusted App in `peerMergeAuthors`
  (below), such as a remote captain or the Chief Engineer's App, never its
  own. Stargate no longer checks for a human approval: GitHub's branch rules
  are the only place one is required, so an operator who wants one must
  require reviews there. Stargate still checks the head, the target branch
  and that the pull request is mergeable.
  A fleet with one captain has nobody to merge its pull requests: a person
  merges them, or another fleet's captain does, once that fleet's own
  `peerMergeAuthors` names this captain's App for the repository and lets its
  captain merge there. Captains are told to hand each of their own pull
  requests to another captain who is allowed to merge it into its target
  branch, or to a person.
- **v0.57.0 and earlier**: a captain may merge only its own App's pull request,
  and only after a human approved the exact head.

Existing OpenCode sessions can also use the original `subspace-github gh pr merge`
wrapper for `captainMergeRepositories`. It enforces the checkout, squash method
and full reviewed head SHA, but checks neither the author nor an approval.

**Cross-fleet peer merge authors.** In `fleet.json`, set
`githubPolicy.peerMergeAuthors` to a map such as
`{"example/project": [{"app": "remote-captain", "botUserId": 12345}]}`.
Name only repositories already enabled for captain merges; wildcards are not
allowed. Use the remote GitHub App's lowercase slug without `[bot]`, and the
numeric ID of its bot user (the pull request's `user.id`, not the App or
installation ID). List at most 20 distinct Apps and bot user IDs per
repository, none of them local officer Apps. Setup requires a Stargate adapter
that supports `trustedRemoteAuthors` when any authors are listed. No remote
credentials are installed. The officer `merge` operation still refuses a
captain's own pull request; GitHub's branch rules still apply.

Use the full SHA the captain reviewed and check the repository's approval
and CI requirements first. The helper scopes the installation token to that
repository and sends an immediate merge request. GitHub enforces branch
protections and refuses a changed head SHA. Crew hand the PR and head SHA back
to their captain. The helper refuses merges from crew worktrees. Crew still
share the captain's Linux user and GitHub App.

**Chief Engineer pull requests.** If the Engineer publishes updates to a
private deployment repository, append it to `repositories` so the captain
has a checkout. Keep the existing first repository. The rear admiral and
each captain need distinct Apps with access to the private repository.
The merging captain needs Contents write. Use a separate publication App
for the Engineer, distinct from all officer Apps. In `githubPolicy`, set
`captainMergeTargets` for the deployment repository to its protected branch
and add the Engineer App to that repository's `peerMergeAuthors` list.
The Engineer's publication settings alone do not enable a captain to merge.

Have the publisher send the PR number and head commit to an independent
captain. The captain checks the proposed versions, local changes, reviews
and CI, then uses the officer command above in the deployment checkout.
Verify that the PR author and merger are different Apps and that each
fleet reports the merged versions after updating. Merge settings do not schedule
reviews or install updates by themselves.

### Workflow file pushes

GitHub refuses a push that creates or changes a file under
`.github/workflows/` unless the token carries the **Workflows** permission,
and the Git credential helper normally asks only for Contents. Ask the
operator before enabling workflow pushes. Pass
`--workflow-repositories example/project[,example/library]` to `install.sh`
or `subspace-setup`. Setup saves this list as
`githubPolicy.workflowRepositories` in the fleet definition. The default is
an empty list. Pass `--workflow-repositories none` to turn it off. Use the
GitHub owner and repository names from the fleet's repository URLs.

For a listed repository, the Git token of every member whose GitHub App has
Contents write also carries Workflows write. Crew use their captain's App, so
they can push workflow changes too. A rear admiral with Contents read gets no
extra permission. Git asks the helper for the same token to fetch and to
push, so a member's fetches from a listed repository carry it too. Tokens
for other repositories, the installer's read-only clones and reference
checkouts, and `subspace-github gh` keep their usual permissions.
Protected branches stay guarded by the pre-push hook and the repository's
branch rules, so workflow changes still arrive through feature branches and
reviewed pull requests.

Each App's registration and installation must have **Workflows: Read and
write**, and an organisation owner may need to approve the permission update
for the installation. Otherwise GitHub refuses to issue the member's Git
token for a listed repository, so fetches fail as well as pushes. Rerun
setup as root after changing the list, or after the installations gain the
permission, so each member's GitHub policy is rewritten.

### Add private repositories later

A fleet installed without its private repositories gets them once the rear
admiral and every captain have a GitHub App that can read them (a distinct
App each; the installer refuses private repositories otherwise). On a VM set
up by `subspace-setup`, as root:

1. Add each officer's `githubApp` block, as above, to its entry in
   `/root/fleet/fleet.json` (`rearAdmiral` and each of `captains`).
2. Put each officer's private key in
   `/root/fleet/fleet.secrets/<member-id>/github-app.pem`, mode `0600`, in a
   directory with mode `0700`.
3. Add the repositories to `repositories` in `/root/fleet/fleet.json`, in the
   order you want, each as `{"id": "...", "url": "https://github.com/...",
   "private": true}`. The first is each captain's crew's default and is fixed
   once a captain with crew starts.
4. Check, then apply: `sudo subspace-setup --dry-run`, then
   `sudo subspace-setup`; or, from your machine, `./install.sh --target NAME
   --yes --dry-run` and then without `--dry-run`.

A run without `--repositories` keeps the list in `fleet.json` exactly as it
is, in its order, and keeps every field added to an officer's entry by hand,
`githubApp` included; setup reads the keys from `/root/fleet/fleet.secrets/`
itself. Passing `--repositories` instead replaces the list: a repository it
names keeps its `private` flag, but a new one is public, so add private ones
by editing `fleet.json` as above. Adding repositories also gives the captains
their crew (`--crew-claude` and `--crew-codex`, two of each by default).

## Read-only cloud access

The reference deployment used Azure managed identity and Key Vault. The
public installer provisions individual credential files into
`~/.config/subspace/cloud/` for the rear admiral and each captain. A
captain's crew use, and can read, the captain's files. Put `kubeconfig` and
`database-dsn` in `<secrets-dir>/<agent-id>/` or its `cloud/` subdirectory,
and use `cloud/` for other client configurations. Supply owner-only regular
files.
Installed files are owned by the agent and have mode `0600`. The private
SSH bundle also carries these files. The VM keeps an owner-only input
snapshot for unattended upgrades.

Point clients explicitly at these files, for example
`KUBECONFIG=~/.config/subspace/cloud/kubeconfig`. Scope Kubernetes access
to the needed namespaces and read verbs, restrict database users to read
privileges on the required schemas, and use repository-scoped GitHub Apps.
Use short-lived credentials or rotate them regularly. Pass a fresh
`--secrets-dir` to replace individual credentials. Upgrades keep omitted
files and warn when reusing installed credentials without a secrets
directory. Use `--prune-secrets` with an existing secrets directory to
remove managed cloud files omitted for active agents and the keys for Apps
removed from their configuration. Credentials for enabled integrations must
still be supplied for that operation. Revoke credentials when retiring an
agent.

## Stakeholder messaging

Stakeholder messaging connects only the rear admiral to Slack or Teams, with
sessions of their own; to give an officer its own Slack bot on the session
its IRC uses, see [Slack for officers](#slack-for-officers). Either transport
can be configured independently. Captains coordinate over IRC, and crew only
through their captain.
Step-by-step guides: [Slack](../docs/slack.md) and [Teams](../docs/teams.md).

- Set `stakeholders.slack` to an `appId` and explicit `users` and
  `channels` arrays of Slack IDs. Supply Socket Mode app and bot tokens
  as `<secrets-dir>/<rear-admiral-id>/slack-app-token` and
  `slack-bot-token`, both mode `0600`. See
  [Stargate's Slack scope list](https://github.com/aiconsultancy/stargate/blob/fcf6ac75d9c780878c06c8b49fb160e4a27832ff/docs/slack-scopes.md).
- Set `stakeholders.teams` to an Azure Bot `botClientId` and `tenantId`.
  For standalone permissions, add an explicit `users` array of Entra object
  IDs and optional `channels`. With signed Subspace IRC permissions, configure
  `projectChatAccess` and the enrolled conversations. The Bot Framework backend uses an Azure
  user-assigned managed identity at runtime. Route the bot's HTTPS
  `/api/messages` callback to `/var/lib/subspace-fleet/teams/bot.sock`.
  Set `socketGroup` to an existing Linux group for the trusted reverse
  proxy. Follow [Stargate's Teams guide](https://github.com/aiconsultancy/stargate/blob/fcf6ac75d9c780878c06c8b49fb160e4a27832ff/docs/teams.md).
  To receive personal-chat documents, add the tenant's exact SharePoint
  hostname to `attachmentFileHosts` and enable file support on the Teams app
  package. See the [Teams setup guide](../docs/teams.md#5-configure-the-fleet).

## Slack for officers

### Restricted participants and decision cards

An officer's `slack.participants` can admit people for questions and feedback
in listed channels. Set `users` to exact Slack member IDs outside the officer's
operator `users` list. Set `channels` to exact public or private channel IDs.
Supply `backend.url` and `backend.directory` for a dedicated OpenCode service
that runs under its own account with its own session state. The installer uses
the service you supply. Provide its HTTP Authorization header value in
`<secrets-dir>/<member-id>/slack-participant-authorization`. The installer's
private gateway environment supplies the header to the configured endpoint.
Set `issueIntake: true` only once the dedicated service has a tracker tool that
submits an unassigned issue and enforces review before assignment or work.

For a loopback participant engine that uses the fleet's model proxy, set
`slack.participants.modelProxyUser` to the engine's dedicated Linux account.
Create the account before upgrading. The installer admits that UID to the
model proxy's port. The engine needs its own authentication, policy and private
state. To retire the account, remove `modelProxyUser` and apply the installer
before deleting the account so its UID no longer has the proxy grant.

One officer can set `slack.decisionRelay.url` to the HTTPS origin of a tracker
relay and optionally set `slack.decisionRelay.linkBase` to the decisions page
base URL. Put the relay token in `<secrets-dir>/<member-id>/slack-decision-relay-token`.
The relay must identify the actual Slack respondent and verify their authority
for the decision. Replacing either endpoint requires supplying its credential
again. Use a Stargate release that supports the participant settings before
enabling this configuration.

The rear admiral and any OpenCode captain can have a Slack bot of their own,
so people reach that officer in Slack as well as on IRC, in the same session.

**Create one Slack app per officer**, named after it. Follow steps 1 to 3 of
the [Slack guide](../docs/slack.md) for each app, with the officer's member
ID in place of the rear admiral's, or
[Stargate's Slack setup](https://github.com/aiconsultancy/stargate/blob/fcf6ac75d9c780878c06c8b49fb160e4a27832ff/docs/setup.md)
and its [scope list](https://github.com/aiconsultancy/stargate/blob/fcf6ac75d9c780878c06c8b49fb160e4a27832ff/docs/slack-scopes.md).
Stargate uses Socket Mode, so the VM needs no inbound port and Slack needs no
signing secret. You need the app's **App ID** (`A…`), an app-level token
(`xapp-…`) with `connections:write` and, once the app is installed, its bot
token (`xoxb-…`). Invite each bot to the channels where it should answer.

**Configure** the officer's entry in `fleet.json` (fictional IDs shown):

```json
{
  "id": "ouzel",
  "name": "Ouzel",
  "slack": {
    "appId": "A0EXAMPLE01",
    "users": ["U0EXAMPLE01"],
    "channels": ["C0EXAMPLE01"]
  }
}
```

- `appId` is the officer's own app. Every bot needs a distinct app, distinct
  from `stakeholders.slack` too.
- `users` and `channels` say who may address the bot and where: explicit
  member IDs (`U…` or `W…`) and conversation IDs (`C…`, `G…`, or `D…` for a
  direct message). Both are required and must not be empty, and `*` is
  refused, so nobody can address a bot unless you list them.
- `mentionOnly` defaults to `true`: the bot starts a turn only when it is
  mentioned. Set `false` to answer every message from a listed user in a
  listed channel.

**Secrets.** Put the tokens in the officer's secrets directory, never in
`fleet.json`: `<secrets-dir>/<member-id>/slack-app-token` (`xapp-…`) and
`slack-bot-token` (`xoxb-…`), owner-only files (mode `0600`) in a directory
without group or other write access, as for the rear admiral's stakeholder
bot. The installer keeps root-only copies in
`/etc/subspace-fleet/extra-secrets.json` and gives them to the gateway only
through its private runtime settings, as `SLACK_APP_TOKEN_<ID>` and
`SLACK_BOT_TOKEN_<ID>`, where `<ID>` is the member ID in capitals with
hyphens as underscores, such as `SLACK_BOT_TOKEN_OUZEL`. Stargate's
configuration names only the variables. Two officers cannot share a token.
The installed copies record their app: after changing an officer's `appId`,
supply both of the new app's tokens, or the run stops.

**One session on Slack and IRC.** The installer adds the bot to the gateway
that serves the officer's IRC registration, with the same backend: engine,
agent, directory, permissions and pinned root (`backend.sessionID`). Since
v0.43.0, Stargate lets one Slack bot and one IRC registration pin the
same OpenCode root
([Stargate's notes](https://github.com/aiconsultancy/stargate/blob/fcf6ac75d9c780878c06c8b49fb160e4a27832ff/docs/irc.md#one-captain-on-slack-and-irc)),
so a request on either reaches that session. Each transport keeps its own
queue and answers only the requests it received: a Slack request is answered
in Slack, an IRC request on IRC. A turn that arrives while the other
transport's turn runs waits for it, within its time limit, and crew results
return to the transport that asked. The officer's `AGENTS.md` gains a Slack
section explaining the source line (`s=slack;c=…;t=…;m=…;u=…`) that Stargate
puts at the start of each pinned Slack request.

- **A captain with crew** has its pinned root already
  ([Captain sessions](#captain-sessions)). Its bot, like its IRC
  registration, joins the gateway once the pin is rendered.
- **The rear admiral** gets a pinned root when it has its own bot, as it does
  for [agent dispatch](#agent-dispatch), in its reference checkout of the
  first repository. Its first repository is then fixed, as for a captain. In
  a fleet without repositories the root is pinned in the rear admiral's
  workspace and stays there when repositories are added, because the
  installer never moves a pinned session. Remove its bot, with dispatch off,
  and its IRC goes back to a session per conversation.
- **A captain without crew** has no pinned root, and the installer does not
  pin one for Slack, because a pin fixes its crew roster. Its bot answers,
  but Slack threads and IRC conversations keep separate sessions. Give it
  crew to share one.
- **`claude-sdk` officers** cannot have a bot: Stargate's Claude backend has
  no root to share, and their gateway runs as the officer, whose model could
  read the tokens.
- **The rear admiral's own bot replaces `stakeholders.slack`**, which keeps
  sessions of its own and reads the same token files; set one or the other.
  [Quota notices](#crew-quota) post through whichever it has. Teams keeps
  its own sessions.

`--dry-run` validates the settings and both tokens, lists each bot with its
app, allowlists, session and variable names, and refuses an officer whose
settings or tokens are incomplete. Upgrades keep the settings, and
`subspace-setup` keeps them as it keeps other fields added to a member by
hand. Without a secrets directory, an upgrade keeps the installed tokens.
Remove `slack` from an officer to remove its bot and its variables from the
gateway. Its tokens stay in the root-only copy until `--prune-secrets`;
revoke them in Slack, or delete the app.

## Medical ship

Set `medical.enabled` to `true` and specify the Sentry `organisation` slug
and `projects` to watch. Use project slugs with Sentry SaaS or self-hosted
Sentry 26.6.0 or later. Use quoted numeric project IDs on older installations.
`baseUrl` defaults to `https://sentry.io` and accepts the organisation's
regional API origin or your self-hosted HTTPS origin. If a self-hosted
instance serves issue links on a separate HTTPS host, set `permalinkHost`
to that hostname, for example `issues.example.com`. Links use HTTPS port 443
when this setting is supplied. Set `environment`
to filter issues, or omit it to cover all environments. `intervalSeconds`
defaults to 10,800 (three hours) and accepts 300 to 86,400. Increase any
shorter interval in the fleet configuration before upgrading.
[Sentry issues API](https://docs.sentry.io/api/events/list-an-organizations-issues/)
and [Sentry 26.6.0 API changes](https://github.com/getsentry/publish/issues/8571).

Choose a dedicated IRC SASL `account`. `channel` defaults to Starbase.
Set `target` to a captain or rear-admiral ID to tag and wake that officer
in their own channel. The target's channel becomes the default, and a
supplied channel must match it. Without a target, the post is informational.
Local Ergo seeds the account and channel. On remote IRC, register the
account (use the same nick), grant it access to the channel and ensure the
server supports IRCv3 `echo-message` for delivery confirmation.

In `<secrets-dir>/medical/`, put the Sentry bearer token in
`sentry-auth-token` and the SASL password in `irc-password`. Set both
files to mode `0600`. Create a Sentry internal integration with
**Issue & Event: Read** (`event:read`). Its token is organisation-wide.
The installer stores the service credential in a root-owned
mode-`0600` file and systemd supplies it to the dedicated service account.
Dispatch bundles and upgrades use the same private inputs, and the
`medical` member ID is reserved. For investigation, give the target
officer a separate read-only integration token at
`<secrets-dir>/<agent-id>/cloud/sentry-auth-token`, also mode `0600`.
The installer puts it in that officer's
`~/.config/subspace/cloud/sentry-auth-token`. Configure a read-only Sentry
client in the officer's harness to use this file. The officer reports
findings in IRC and routes repairs through normal review and delivery.

`subspace-fleet-medical.timer` checks unresolved error and fatal issues
seen in the last seven days. To restrict alerts to HTTP 5xx issues, set
`http5xxTag` to the name of a Sentry tag that your service sets to its own
three-digit HTTP response status, such as `http.server.status_code`.
Sentry applies the tag filter in issue search. Untagged errors are omitted
when the filter is enabled.
[Sentry search syntax](https://docs.sentry.io/concepts/search/).

Each poll scans up to three unresolved issue pages of 100 rows. With no
configured environment, it also checks the first production page and gives
those matches priority. Within those groups it ranks fatal before error,
then by affected users, event count and most recent occurrence. It records
up to three pending alerts before sending and retries unconfirmed posts.
Up to three issue alerts are sent per poll, each with severity, project
slug and a validated HTTPS issue permalink. IRC confirmation clears the
queued delivery and records the issue's latest occurrence in private SQLite
state, which survives restart and upgrade.

A later occurrence can become eligible again when Sentry marks it regressed
or after the poller sees it resolved. The poller reads one page of recent
resolutions for that check. When Sentry supplies a regression inbox entry,
its `date_added` distinguishes a new regression from a continuing one.
If a request fails, the poller stops scanning and keeps the alerts it
already found. For rate limits and server errors it respects `Retry-After`
up to 24 hours before contacting Sentry again. It retries a failure notice while the
outage continues and posts a recovery notice after a confirmed failure notice.

Use
`sudo systemctl start subspace-fleet-medical.service` to poll immediately
and `sudo journalctl --namespace=subspace-fleet -u subspace-fleet-medical.service`
to inspect the result.

## Chief Engineer

The [Chief Engineer guide](docs/chief-engineer.md) walks through turning it
on, checking it, the source inventory, turning it off and troubleshooting.

The Chief Engineer is a supervised service that keeps its fleet VM running,
including when Stargate, IRC or the API is down. It is off by default.
Every `checkIntervalSeconds` it checks the fleet's units and endpoints. It
restarts an enabled service, or starts an enabled timer, that has stopped
or failed. It reapplies the installer, with the installed inputs, when a
unit is missing or invalid, a setting has changed or a restart did not
restore the service. If reapplying does not restore it either, it records a
novel fault. It reports each repair to its IRC channel and queues the
reports while IRC is down. A separate model worker takes novel faults
and admitted operator requests one at a time. Health checks do not wait
for model calls. Preparing updates comes in a later release.

The inactive update planner discovers releases through GitHub’s public
release catalogue and verifies the selected tags with Git. Private and
non-GitHub catalogues are not supported by this discovery path; a Git
credential alone does not grant catalogue access. If the catalogue is
unavailable or rate limited, the planner does not fall back to Git tags.
It honours older installers’ explicit Stargate pins and resolves the latest
stable release for installers that follow it.
Each full Git transfer has a ten-minute cap. The per-command caps can add
up to more than the update unit’s twenty-minute limit. A shared deadline
that reserves time for cleanup is required before enabling the gate.

Set `engineer.enabled` to `true` and choose a dedicated IRC SASL `account`.
`channel` defaults to Starbase. `checkIntervalSeconds` takes 60 to 86,400
seconds (300). `model` records the model it will use
(`claude-proxy/claude-opus-5-6#xhigh`): a `claude-proxy/` or `openai-proxy/` model
with an optional `#effort`. Like an officer's, it needs a signed-in account
of its family ([officer models](#officer-models)). `deploymentRepository` optionally names the
HTTPS Git URL of the fleet's deployment repository. To add the Engineer to a
running fleet, add the section and run the installer or `subspace-setup`.

Its own unit, `subspace-fleet-engineer-survey.service`, surveys the installed
sources when the installer activates the Engineer and with each daily repair
check, apart from repairs: nothing it does or fails to do stops them. It stores
`inventory.json` in its state directory and reports new or changed findings to
IRC. The inventory distinguishes the running gateway from its next launch. It
reads the root-only fleet inputs (the installed `fleet.json` and guided setup's
inputs) and inspects the local IRC container through the Engineer's sudo grant,
read-only. Run the installed `engineer_inventory.py --no-fetch` for local
evidence only.

For private HTTPS repositories, provision a root-owned `0600` Git credential
store at `/etc/subspace-fleet/engineer/git-credentials` and rerun the
installer. Use read-only credentials, one line per repository with its path,
for example `https://user:TOKEN@github.com/example-org/example-repo.git`:
Git matches each entry by repository, not host. systemd supplies the file to
the survey alone; removing it later runs the survey without credentials. The
installer does not copy it into fleet configuration.

Local Ergo seeds the account and channel with an installer-generated password.
The installer keeps one local password per account, even when pruning, changing
accounts or switching to remote IRC. Remove any `fleet-engineer/irc-password`
file before using local IRC, whether the Engineer is on or off. To change the
local password, choose a new `engineer.account`. If the credential cache was
lost and the newly generated password cannot sign in to the old Ergo account,
choose a new account. Names kept in the cache remain reserved on local IRC even
when the Engineer is off. A new `engineer.account` cannot take a name another
account of the installed fleet holds on local IRC, such as a medical ship's
retired in the same upgrade, or any name the installer has seeded on local IRC
since it began recording them in the credential cache: choose an unused name.
The installer never reads Ergo's own accounts, so a name seeded before that
record existed is not caught; choose one no account has used.

On remote IRC, register the account, grant it the channel and supply its
password in `<secrets-dir>/fleet-engineer/irc-password` (mode `0600`). Use a
distinct remote password. Even after pruning, the installer refuses a password
used on local IRC or the last remote password if it belonged to a different
endpoint or account.

`requestAccounts` lists the IRC accounts that may send the Engineer
requests once IRC intake is available. It is empty by default. It cannot
name an officer, the medical ship, the Engineer or the local IRC operator.
With standalone IRC permissions, each must be in `irc.allowedAccounts`.
Like IRC, both lists compare accounts without case.
On the VM, only root can submit local requests by default. To opt in another
existing Linux user, list its account in `engineer.requestUsers` and apply the
installer configuration; an account whose UID belongs to a fleet service is
refused, whatever its name. `operatorUsers` does not grant request access:
these requests can direct a model that has root-equivalent sudo. Requests go
through the Engineer's socket in `/run/subspace-fleet-engineer/`. systemd
creates the directory when the service starts. Only the Engineer can create
its socket there, and it checks the caller's Linux user on each connection:
its UID, and the account name that UID has now, against the grant in
`/etc/subspace-fleet/engineer-requests.json`, which it reads for every
connection and which only an install writes (root's, mode 0644: UIDs and names
are not secret; checkout and session updates leave it as it is). The kernel
reports only a UID, so accounts that share one cannot be told apart: the
installer refuses a requester whose name is not its UID's own account name.
To revoke an account, drop it from `engineer.requestUsers` and apply the
installer configuration. The installer's first step under its lock, before
it installs anything or checks the rest of the configuration, reads only
`engineer.enabled` and `engineer.requestUsers` and removes revoked names from
the grant, by name alone; prepare then checks the host's accounts before
packages, checkouts or services change. The next connection is refused without
a restart, even if a later step fails or the configuration has another error.
New identities are admitted only after the configuration checks, service
activation and commissioning succeed, when the installer resolves the
prepared requesters and their service-account exclusions again. Render and
commissioning use the private installation snapshot. Publication checks the
service accounts recorded by render and refuses to publish if a binding has
changed. While the installer publishes the grant and clears the pending markers,
`engineer-requests.json.publishing` keeps admission root-only. If that
publication fails, the guard stays. If writing the guard during publication
fails, the installer deletes the grant rather than publishing it unguarded.
If the installer cannot narrow the grant, it first raises the guard, then
waits briefly for any in-flight requests. It keeps the old grant so root
access remains available. Uninstall deletes the grant only after shutdown,
and removes the guard only after syncing that deletion. A successful operator
install can admit non-root requesters again. `--no-systemd` leaves only the
narrowed grant on install.
`engineer.py status` reports `publicationGuard`: `true` means non-root requests
are paused until a managed install successfully publishes the grant and durably
clears the pending markers.
The listener rechecks authorisation under `engineer-requests.json.lock`, a
root-owned file with mode `0640` and the Engineer's group. If the lock is
busy, the caller retries; if it is missing or unsafe, the listener reports
that the request is unavailable. `engineer.py status` shows `lockHealth`.
Revoke before removing an account so a later account with the
same UID is not granted. `engineer.py status` shows the grant in effect and
the observed listener (`stopped` without its runtime directory, `listening`
with a socket, otherwise `retrying`), even if the grant is missing (`null`) or
cannot be read (`grantError`). A missing or malformed grant refuses every
request. As root or an `engineer.requestUsers`
account, without IRC, Stargate or the Subspace API:

```sh
/opt/subspace-fleet/lib/engineer_requests.py request 'Why is example-captain offline?'
/opt/subspace-fleet/lib/engineer_requests.py request-status 1
```

A request is at most 2,000 bytes of UTF-8 text; put `--` before text that
starts with `-`. If admission is unconfirmed, retry with the same text and the
printed `--request-id`, which returns the same number. Options go before `--`:
`engineer_requests.py request --request-id UUID -- '-leading text'`.
`request-status` shows the sanitised answer, or why there is none; everyone,
root included, sees only their own requests. Do not include credentials in a
request. The client reads no configuration.

The intake answers one caller at a time. It checks the caller's Linux user
before reading anything, so only root and users in `engineer.requestUsers`
can hold it, each for at most one read deadline and the journal's bounded
wait; a caller that times out retries with the same request ID.

When a repair needs a model, the Engineer uses the fleet's existing model
proxy and provider, as the officers do. Its firewall rule lets it reach the
proxy and no other service the fleet's firewall guards. The fleet's proxy client key is in
`/etc/subspace-fleet/engineer.json` beside its IRC password (root's, mode
`0640`, readable by the Engineer's group), and each install rewrites it, so
a rotated key reaches the Engineer.
`/etc/subspace-fleet/engineer-opencode.json` holds the model, provider and repair agent, but no credentials.
The launcher uses a systemd deadline, keeps recovery receipts and rejects managed or project configuration.
Failures that never reached the model (`UNAVAILABLE`, `PROVIDER_UNAVAILABLE`, `SYSTEMD_FAILED`) back off for 5, 15 and 60 minutes, then hold.
Active attempts are recovered, not replayed. No attempt starts while the proxy is down, and no repair runs while one may be live.
Status lists the repairs skipped for that, and why each queued job last waited.
A retired model job leaves its escalation backoff in place. The same target can escalate again only after a healthy pass expires that retry row.
A receipt needs a matching completion record so that a stray file cannot trigger a retry or supply an answer.
The launcher and its repair tools share the same trusted administrator account. The completion record and
shell environment cleanup provide no protection against deliberate changes by that administrator.

The installer creates the `ss-fleet-engineer` account, with its state in
`/var/lib/subspace-fleet/engineer`, which stays when the Engineer is off.
**The account has general, passwordless sudo on the VM and is
root-equivalent.** The installer installs `sudo` if missing. Plan and prepare
refuse an account that is not this fleet's or whose primary group is not the
dedicated `ss-fleet-engineer` group. The installer rechecks the group before
publishing the settings.
Plan and prepare also check an existing `/etc/sudoers`,
and that `/opt/subspace/bootstrap`, which a reapply runs, is root's alone, has
an executable `install.sh` and matches the payload being installed file for
file. A real run that cannot verify the account removes the rule before it
stops; a dry run without root leaves what it cannot read to the real run. Use
guided setup or provide a matching bootstrap copy. Only the installer grants the
`visudo`-checked rule (mode `0440`). It then checks the whole sudo policy and
that the Engineer can run `sudo -n /bin/true`, and fails loudly if a later rule
asks it for a password. Fleet checkout activation and commissioning never
recreate a removed rule. A grant survives a later installer failure so the
Engineer can repair that install.
An install with the Engineer off removes its rule as soon as input
preparation succeeds, before installing fleet packages or fetching checkouts.
`install.sh uninstall` removes the rule first. The installer adds no account
to sudo groups. Installing `sudo` activates the distribution's stock
`%sudo` and `%admin` rules for existing members. The
[privacy audit](../INSTALL.md#check-that-the-fleet-is-private) flags a present
rule if it has changed, `/etc/sudoers` does not include it, or the Engineer is
off or its service is absent. It also checks the registered account and its
dedicated primary group, and verifies that the Engineer can run one command
through sudo without a password. `/etc/subspace-fleet/engineer.json` gives the
Engineer its components' sources, its units and its IRC sign-in. Only root and
the Engineer's dedicated group can read it: the installer publishes it without
any access ACL, and replaces an installed copy that has one. With the Engineer
installed or enabled, `--no-systemd` is refused, as [Quick start](#quick-start)
explains.
`subspace-fleet-engineer.service` starts at boot, restarts whenever it stops
and depends on no other fleet service. The installer starts its units right
after verifying sudo, or stops, disables and removes them when the Engineer is
off, before it checks the rest of the fleet.
`subspace-fleet-engineer-daily.timer` runs the same check daily, even if the
service has stopped. It also queues [automatic updates](docs/chief-engineer.md#automatic-updates).
The follow timer handles shared deployment reviews and merged pins.

### Installer locks

Two root-owned files serialise everything that changes an installed fleet:
`/run/subspace-setup.lock` (setup's) and `/run/lock/subspace-fleet.lock`
(the installer's). A writer that needs both takes the setup lock first. The
cooperating writers are the host's payload receiver and the `subspace-setup`
launcher (`vm/receive-payload.sh`, `vm/setup-launcher.sh`), setup itself
(`vm/setup_inputs.py`), the installer (`install.sh`, including the lock it
inherits on descriptor 9 from a reapply or a prepared apply), the maintenance
timers (`runtime.py maintenance`), [planned restarts](#planned-restarts-and-reboots)
(`lib/fleet_restart.py`) and the Chief Engineer's lease broker
(`lib/engineer_reapply_unit.py`, which passes both locks to the deploy
executor).

None of them truncates, replaces, moves or removes a lock. Before opening a
lock, each checks that every folder above it is a real directory that root
owns and no one else can write, unless the folder is sticky, as `/run/lock`
is.

- The Bash writers (`install.sh` and the two setup scripts) also check,
  before opening it, that the path names a regular file of root's, not a link,
  pipe or other entry. A missing lock is first made as a private file and
  linked to the name, which never replaces an entry that appeared meanwhile.
- The Python writers (setup, the maintenance timers and the lease broker)
  open the lock without following a link and without waiting on a pipe, then
  check the descriptor they opened before they lock or use it.

Once the lock is held, after any wait and when adopting a descriptor it
inherited, each writer checks that the path still names the file it locked: a
regular file of root's that no one else can write. A writer that finds
anything else stops before it changes the fleet. These writers all run as
root.

These checks hold only among cooperating writers. They cannot stop another
root process replacing a lock file out of band, and a reboot clears `/run`:
each lock lasts for one boot.

### Preparing updates

The [Preparing updates guide](docs/chief-engineer.md#preparing-updates) describes
the dormant update unit, local `update-check` request, and the redacted `update`
object in `engineer.py status`. This build does not start or schedule the update
unit and does not change the repair loop.

**Reconciling a quarantined Git store.** A repository's `<store>.lock.intent`
records the owner while a grouped Git command can still be writing. A different
boot or a confirmed stopped service scope permits recovery under the repository
lock. An unresolved intent blocks access even if the quarantine stamp is empty
or partial. Do not remove it simply because the owner PID no longer exists:
Git helpers can outlive that process.

If the Engineer reports a store requiring reconciliation, stop the relevant
survey, update or rollout writers and confirm that their Git process groups
are gone, or reboot the VM. Use the intent's recorded boot, process and service
identity when checking. As the store owner, acquire an exclusive flock on the
reported `<store>.lock` and keep it through reconciliation. Verify the bare
repository and the refs it owns before clearing anything; preserve inconsistent
state for investigation. While still holding that lock, truncate **that same
lock file** to zero bytes (a failed stamp can leave reserved or partial bytes),
then remove `<store>.lock.intent`. Never unlink or replace the lock file and
never clear another writer's individual Git lockfiles. Release the flock and
retry the survey or update. If you cannot prove the writers stopped, leave the
intent in place.

The survey and rollout designation use the shallow `deployment-survey.git`
snapshot. The updater uses `deployment.git`, which must have full history and
can hold unpublished Engineer branches and input pins. A failed repository
probe is not evidence that an intent or stamp can be cleared.

After an upgrade, offline inventory for a remote deployment repository
reports unknown pins until the first successful survey fills the new snapshot.

Shallow boundaries apply to the entire object database. A commit outside
today's branches can still be an input to a recorded plan or become reachable
again on the next refresh. Removing old survey refs cannot prove that all
parents are present. Keep the boundaries until Git restores the history.

On upgrade, the updater can clear old shallow boundaries in `deployment.git`
from the verified local mirror under the repository lock. If the mirror lacks
a boundary, the updater names the store and missing commits and refuses to use
it. Make the missing commits reachable from a branch or tag mirrored from
the configured repository and retry. If that is impossible, stop the writers
and hold the store's flock as above.
Preserve the intact repository, including its refs, objects and shallow
metadata. Reconcile any unpublished changes and recorded plans or pull
requests before rebuilding the store. Never delete or edit the `shallow` file
to clear an error: that does not restore the missing history.

### Chief Engineer acceptance

Prove the Engineer on a disposable fleet VM, never on one that does work.
Mark the VM with `sudo touch /etc/subspace-disposable`. Run each scenario as
root from the installer copy on the VM. For the gateway scenarios, start a
detached system service and **log out of every VM session** so the harness can
inject the fault. Do not log back in until the run finishes. For example:

```sh
sudo systemd-run --collect --unit=engineer-acceptance \
  /opt/subspace/bootstrap/subspace-installer/tests/engineer_acceptance.py break-gateway --yes
exit
```

| Scenario | What it proves |
| --- | --- |
| `break-gateway` | Waits for logout, checkpoints the last run ID under the health-pass lock, makes the gateway's settings unreadable and stops it. It requires a newer restored run and a healthy non-deferred pass covering that run, restored file permissions, dashboard and officer request where applicable. It checks for logins throughout recovery. On timeout it restores the file and starts the gateway itself. |
| `boot-baseline` | Before rebooting, record the current boot privately on the disposable fixture. Requires the marker, not `--yes`. |
| `after-reboot` | Requires a different boot from the baseline on the same fixture. This boot's journal must show the Engineer started before the first login, then the harness runs `break-gateway`. |
| `reinstall` | Reruns the installer the Engineer would use and compares accounts, unit enablement, groups, observed sudo policy (`sudo -n -l -U`), the sudoers rule, and journal run and report IDs and delivery-state transitions. A failed policy query is not a denial. |
| `queued-report` | After logout, blocks IRC and stops the gateway. It waits for the restored run's report to queue before unblocking, then follows that exact report and all reports in scope at unblock to their terminal states, with no new report left uncertain. |
| `inventory` | Captures `engineer_inventory.py`'s output privately, or records `skipped` when it is not installed. It needs neither the marker nor `--yes`. |
| `engineer_prepare_update.py --yes` | Its own entry point, not a scenario of `engineer_acceptance.py`. Run it only from a trusted, root-owned clean source archive on a marked disposable VM. Run the script directly as shown below, or with `/usr/bin/python3 -IS`; do not use `..` or a link in its path. The required interpreter flags exclude inherited `PYTHONPATH`, startup customisation and site directories (`.pth` files). Before importing archive helpers, the entry checks the archive's ancestors and its `subspace-installer/` tree and refuses checkouts, links, non-root ownership or writes by other accounts. It checks staged fixture inputs as bounded regular files (at most 4 MiB). Checks the release gate, stale executable refusal, requester grant, shared scratch, transient writer retirement and interruption recovery for a fixture plan. Allow at least 21 minutes for the rendered startup timeout exercise. It does not prove live credentials or integrations. |

Make the archive with closed modes, so the guard accepts it, then run the
entry point from it:

```sh
sudo install -d -m 0700 /root/subspace-archive
(
  set -e
  source_dir=$(sudo mktemp -d /root/subspace-archive/source.XXXXXXXX)
  archive=$(mktemp)
  trap 'rm -f "$archive"' EXIT
  git -c tar.umask=0022 archive HEAD > "$archive"
  sudo tar -x --no-same-permissions -C "$source_dir" < "$archive"
  sudo "$source_dir/subspace-installer/tests/engineer_prepare_update.py" --yes
)
```

For offline tests, `tests/no_host.py` is a diagnostic, not a sandbox. It
rejects selected Python audit events on absolute fleet paths, including in
Python children that inherit its startup hook. It does not check all path
or account lookups, metadata probes, shell reads, or isolated Python children.

For the focused check-group receipt on a **fresh disposable Debian 12 or
Ubuntu 24.04 systemd guest**, extract a trusted, exact-head source archive
as root into `/opt/subspace-check-group` with root-owned, non-writable-by-others,
world-readable sources. On that guest, as root:

```sh
install -m 0644 /dev/null /etc/subspace-disposable
/usr/bin/python3 -I -B /opt/subspace-check-group/subspace-installer/tests/engineer_check_group_guest.py --yes
```

Expect `Ran 1 test` and `OK`, not a skipped test. The scenario provisions a
temporary user and the Engineer check group, stages the enabled-form unit with
an inert entry point and no credentials, and starts only the bounded scratch
mount and the test's transient units. It never enables or starts the update
planner and tears down its fixture afterwards. A non-root supervisor exports
the checkout; the root harness submits one fixed DynamicUser check and verifies
it can read the group export but not the Engineer-state probe. This proves the
export and read boundary, not the live planner transport or its entire sandbox.
The root harness supplies the manager's mountinfo snapshot because procfs can
deny the exporter direct access to `/proc/1/mountinfo`. Before activation,
separately verify the installed update user's direct mountinfo read and the
production sudo-launched `supervisor` and `privileged` check path. This receipt
does not exercise either.

Every destructive scenario refuses without both `--yes` and the marker and
locks out other destructive acceptance runs through cleanup. Recovery
waits use `--minutes` (20 by default). Reinstall cleanup holds the acceptance
lock until systemd confirms that the installer has stopped. If it stalls,
inspect the reapply unit and restore systemd access before retrying.
The login check counts all sessions, including user managers on versions
of systemd that list those separately. Use the supported Ubuntu 24.04 or
Debian 12 image without lingering users. After the run, read the outcome and
evidence path with `sudo journalctl -u engineer-acceptance.service`. Each run
uses the Engineer's installed modules and opens its journal read-only. The
shareable bundle under `/root/engineer-acceptance/` contains allowlisted
observations and, on successful gateway recovery, the exact run, health pass
and probe results used to accept it. Raw command lines, output and inventory
go to a separate owner-only `/root/engineer-acceptance-private/` folder. Do not
share it. Reinstall comparisons export results, not account or policy snapshots.

Run the scenarios on one disposable VM per source configuration:

| Source mode | Fixture |
| --- | --- |
| OSS | Public component sources; no deployment repository. |
| Private-pin | Public component sources, with a private deployment repository for pins. |
| Fork | A non-public Stargate fork, without a deployment repository. |
| Mixed | For example, a non-public Subspace source alongside public Stargate, or a Stargate fork with a deployment repository. |

Each bundle includes `source.json`: each component's origin classification
and installed pin, without checkout paths or repository URLs. A deployment
URL alone does not prove a private pin: pass `--fixture-cell private-pin`
only on the fixture prepared for that cell. The harness independently checks
the deployment checkout's committed `pins.json` against the installed refs
and origins. Unknown origins, missing pins, unverified deployment pins, and
dirty or unknown bootstrap payloads cannot produce commit-pinned evidence.
This does not depend on the optional inventory command.

## Crew quota

Set `usage.reportChannel` to a Slack channel that the rear admiral can post
to, and supply a distinct owner-only `<secrets-dir>/proxy-management-key`.
The installer enables authenticated, loopback-only CLIProxyAPI management
and Stargate's quota watcher. The optional `usage.families` keys select
Claude, Codex or both through empty objects such as `"claude": {}`. Omit
the selection to watch both. On upgrade, remove any previous
`limitAtPercent` and `pauseAtPercent` settings.

Stargate writes the current state to `quota.json` in the primary gateway's
data directory and posts to Slack as the rear admiral's bot. Slack intake
ignores bot messages. With the [usage guard](#usage-guard) on, these Slack
messages report the observed quota and captains follow the IRC notices
for crew staffing. With the guard off, an admiral relays the notice to the
rear admiral in Slack or Starbase, and the rear admiral directs captains
using the following limits.

- At 25% or less remaining, each captain keeps at most one crew member of
  that family working and holds further assignments as in-flight work
  finishes.
- At 15% or less remaining, captains pause new assignments and resumed work
  for that family, have active crew checkpoint at their next safe point and
  keep task claims.
- Above 25% after a warning, Stargate posts “Quota restored.” and the rear
  admiral tells captains to resume normal staffing.

[Stargate's quota guide](https://github.com/aiconsultancy/stargate/blob/v0.46.0/docs/usage.md#crew-quota-notices).

## Memory limits and swap

Every officer's engine has memory and task limits, sized for the VM, and
the VM has swap. Without them one runaway process, such as a test suite
whose child grows until the VM runs out of memory, makes the kernel kill
processes wherever it must: the officer's engine with it, then again after
each restart. With them the runaway meets its own engine's cap, the kernel
kills it there, and the engine and the rest of the VM keep running.

Each engine's systemd unit gets:

- `MemoryMax`, the hard cap. A captain's crew run inside its engine, so one
  cap covers the whole ship.
- `MemoryHigh`, a soft limit a tenth under it, where the kernel starts to
  reclaim and slow the engine down.
- `MemorySwapMax`, the engine's swap allowance, a fifth of the hard cap.
- `TasksMax=4096`, which stops a runaway that forks.
- `OOMPolicy=continue`: when a process in the engine is killed for memory,
  systemd logs it and the engine keeps running, instead of stopping the
  whole engine as `OOMPolicy=stop`, systemd's default, does.

A Claude Agent SDK officer's work runs in its own gateway
(`subspace-fleet-gateway-agent-<id>.service`, or the rear admiral's
`subspace-fleet-gateway.service`), which takes the officer's limits. The
shared gateway and the model proxy, which every officer depends on, have no
cap, so a leak in either cannot take the fleet off the air by itself;
`OOMScoreAdjust=-500` has the kernel kill an agent's process before either
when the whole VM runs out of memory. Limits need the unified cgroup
hierarchy (cgroup v2), which Ubuntu 24.04 and Debian 12 use.

### Scheduling heavy checks

Captains and crew share a [build procedure](lib/roles/captain/TOOLS.md#shared-build-capacity).
`sharedBuildCapacity` in `fleet.json` defaults to `"coordinated"`. The rear
admiral grants slots for heavy work on the VM, and officers can also use the
shared advisory lock.

Set `"sharedBuildCapacity": "flock"` on a Linux fleet to use the lock for
routine heavy foreground jobs. Captains and crew check host and engine
headroom, then use `flock -n -E 75 --close /opt/subspace-fleet` with the
approved command. Keep working on light tasks if the lock is held and retry
at the next check-in. The rear admiral handles conflicts and persistent
pressure. Each operator must maintain the same lock path across the fleet.
Reduce parallel build workers when several linkers could exhaust a ship's
memory allowance.

### How the installer sizes them

The installer reads the VM's memory (`MemTotal`) on every run.

- **A captain's hard cap** is its share of the VM if up to three ships build
  at full stretch at once: all of it with one captain, half with two, a
  third with three or more. It is never more than leaves the OS and the
  fleet's services their room, the rear admiral its cap and every other
  captain 1 GiB at rest, never more than 32 GiB (no build these fleets run
  needs more; a process that wants more is almost certainly a runaway) and
  never less than 2 GiB. It is rounded down to a whole GiB, or to 256 MiB
  under 4 GiB.
- **The OS and the fleet's services** keep 2 GiB, plus 1 GiB when the
  Subspace API and its PostgreSQL run on the VM and 512 MiB when Ergo does.
  The installer knows the API runs here from `memory.localApi`, which
  `subspace-setup` sets whenever it runs the API on the VM, whatever its
  sign-in, or from an `api.url` on this VM's loopback.
- **The rear admiral's hard cap** is an eighth of the VM, between 1 and
  4 GiB.
- **The soft limit** is the hard cap less a tenth, rounded down to a whole
  GiB (256 MiB under 4 GiB); **the swap allowance** a fifth of it, to the
  nearest GiB and at least 512 MiB.

For example, a 64 GB VM reports about 62.7 GiB. With four captains each
captain's share is a third, 20.9 GiB, so its hard cap is 20 GiB, its soft
limit 18 GiB and its swap allowance 4 GiB; the rear admiral's are 4, 3 and
1 GiB. The caps add up to 84 GiB, more than the VM. That is deliberate: a
cap stops one ship taking the whole machine, and it is unlikely that more
than three build at full stretch at once.

A captain's hard cap, soft limit and swap allowance, with a hosted API and
a shared IRC server (the rear admiral gets 2, 1.75 and 0.5 GiB on 16 GB and
4, 3 and 1 GiB from 32 GB up):

| VM | 1 captain | 4 captains | 8 captains |
| --- | --- | --- | --- |
| 16 GB (15.7 GiB) | 11, 9, 2 GiB | 5, 4, 1 GiB | 4, 3, 1 GiB |
| 32 GB (31.3 GiB) | 25, 22, 5 GiB | 10, 9, 2 GiB | 10, 9, 2 GiB |
| 64 GB (62.7 GiB) | 32, 28, 6 GiB | 20, 18, 4 GiB | 20, 18, 4 GiB |
| 128 GB (125.3 GiB) | 32, 28, 6 GiB | 32, 28, 6 GiB | 32, 28, 6 GiB |

With the API, PostgreSQL and Ergo on the VM, small VMs give one ship less:
10 GiB with one captain on 16 GB, 3 GiB with eight.

The installer never refuses a VM for being small. When a computed captain's
cap falls below 4 GiB, what a typical build or test run needs, the dry run
and the summary warn that builds may be killed for memory and name the
memory the fleet needs, and the install goes ahead with the floor or what
fits. When the hard caps add up to more than the VM, which is allowed, they
say so too. Run the installer again after resizing the VM: the limits
follow its memory.

### Choose your own

Set limits in `fleet.json`'s `memory`, fleet-wide for every officer, in a
`captain` or `rearAdmiral` block for a role, or in an officer's own
`memory`. Each takes `max`, `high`, `swapMax` and `tasksMax`; the officer's
own wins over its role's, which wins over the fleet-wide one, which wins
over the sizing.

```json
{
  "memory": {
    "captain": { "max": "24G" },
    "rearAdmiral": { "max": "4G", "tasksMax": 2048 },
    "swap": "8G"
  },
  "captains": [{ "id": "ouzel", "name": "Ouzel", "memory": { "max": "32G" } }]
}
```

- Sizes are written as in systemd, `24G` or `512M` (GiB and MiB), at least
  512 MiB. A soft limit or swap allowance you do not set follows the hard
  cap you set.
- `none`, or `0`, turns a limit off: the unit then has no such line, and
  systemd's default applies (no memory limit; for tasks, 15% of the
  system's). The one exception is `swapMax: 0`, which means no swap for that
  engine.
- `auto` is the installer's own value, over a less specific setting:
  `"captain": { "max": "auto" }` gives every captain the sizing's hard cap
  whatever the fleet-wide `max`, and an officer's own `auto` does the same
  over its role's.
- `subspace-setup --captain-memory SIZE` and `--rear-admiral-memory SIZE`
  set each role's hard cap (`none` for no cap, `auto` for the sizing again,
  written as `auto` so a fleet-wide `max` does not apply to that role), and
  `--swap SIZE` the swap file (`none`, or `auto`). Setup keeps them on later
  runs, over a value set in `fleet.json` by hand, and leaves the rest of
  `memory` as you wrote it, officers' own included.

A setting that cannot work is warned about, not refused: a cap above the
VM's memory, which the VM runs out of before the cap takes effect, or a
soft limit not below its hard cap.

### Swap

By default (`memory.swap` `auto`) the installer makes sure the VM has swap.
If it has none, it creates `/subspace-fleet.swap`, an eighth of the VM's
memory, between 2 and 16 GiB and at most a quarter of the root
filesystem's free space; turns it on and adds it to `/etc/fstab`, so it
survives a reboot; and sets `vm.swappiness` to 10 in
`/etc/sysctl.d/60-subspace-fleet-swap.conf`, so the kernel swaps only under
pressure. It adds no swap file, saying why, when:

- the VM already has swap, whoever made it: a swap file or partition,
  zram, or swap a cloud agent such as cloud-init set up;
- `/etc/fstab` or a systemd swap unit names swap that is not on;
- the Azure Linux agent manages swap (`ResourceDisk.EnableSwap=y` in
  `/etc/waagent.conf`);
- the root filesystem cannot hold a plain swap file (anything but ext2,
  ext3, ext4 and XFS, such as btrfs);
- the disk is tight: a quarter of the free space is under 1 GiB, or a size
  you set is more than half of it;
- `/etc/fstab` exists but cannot be read. The installer only ever appends
  its one entry to that file, byte for byte after what is there, and never
  writes it from a read that failed.

Whenever the VM has swap, the installer's or another, it sets
`vm.swappiness` to 10 the same way, unless another `sysctl` file sets it:
then the installer leaves that one and removes its own. A size of your
own, such as `"swap": "8G"`, applies only when the installer creates the
file: it never resizes a swap file in use, and when the file is not the
size you set, says how to (`sudo swapoff /subspace-fleet.swap && sudo rm
/subspace-fleet.swap`, then run the installer again). With `auto` it keeps
the file it made, whatever the VM's memory or disk has become since.
`"swap": "none"`
leaves swap and `vm.swappiness` exactly as they are. Uninstalling leaves the
swap file, like other system settings. With `--no-systemd` the installer
does not touch swap.

### Limits set by hand

A limit set on the VM by hand, with `systemctl set-property` (which writes
a drop-in under `/etc/systemd/system.control/`, or `/run/` with
`--runtime`) or in a drop-in file under
`/etc/systemd/system/<unit>.d/`, wins over the installer's, because systemd
applies drop-ins after the unit file. The installer never removes, edits or
repeats them, so a tighter one is never loosened. The dry run, the summary
and `subspace-fleetctl memory` list each one with where it is set and the
installer's own value where that differs, say when an officer's are all the
same as the installer's, and end with the commands that hand them to the
installer: `sudo rm` for the files that hold only limits, which is what
`systemctl set-property` writes, an edit for a file that holds more, then
`sudo systemctl daemon-reload` and the installer again.

### What you see

The dry run, the end of every install and `subspace-setup`'s summary print
lines that start `Memory:` and `Swap:`: the VM's memory, each engine's
limits and why, limits set by hand, the swap decision, and warnings as
`Memory warning:` and `Swap warning:`. On the VM,
`sudo subspace-fleetctl memory` (also part of `sudo subspace-setup status`)
shows each engine's limits as systemd applies them now, its memory use and
peak, its restarts and last result, any limit that differs from the
installer's, the VM's swap, and every fleet process the kernel has killed
for memory since boot: when, which engine, which process and how big, and
whether the whole VM had run out of memory (what caps prevent) or the
process met its engine's own cap (what caps are for) or another limit the
kernel names. That list comes from the journal (`journalctl -k -b`); when
the journal cannot be read, it says the kills are unknown. An engine's own
count of processes killed for memory since it started is every such kill,
whether at its cap or with the whole VM out of memory.

## Operator sites

A fleet VM runs one web server: the installer's Caddy, as the
`subspace-fleet-web` service and the `ss-fleet-web` account. It serves the
[mockup previews](#live-mockup-previews) on loopback, the
[OfficerCode](../docs/headscale.md#officercode) routes and every operator site:
a private HTTPS name in front of a fleet service. Do not install another web
server on the VM; declare each name in `fleet.json`'s `sites` instead. Every
run renders them all into one Caddyfile, `/etc/subspace-fleet/web/Caddyfile`,
which Caddy runs as `caddy.json` beside it; a rerun keeps them, and a site
taken out of `sites` stops being served.

```json
"sites": [
  {
    "name": "fleet-api",
    "hosts": ["fleet.example.com"],
    "address": "10.20.0.6",
    "upstream": "stargate",
    "certificate": "fleet.crt",
    "key": "fleet.key",
    "allow": ["10.20.1.5/32", "10.20.1.6/32", "10.20.0.6/32"],
    "readGateway": { "sources": ["10.20.0.6/32"], "credential": "stargate-token" }
  },
  {
    "name": "previews",
    "hosts": ["previews.example.com"],
    "address": "10.20.0.6",
    "upstream": "previews",
    "certificate": "fleet.crt",
    "key": "fleet.key",
    "allow": ["10.20.1.5/32", "10.20.1.6/32"],
    "paths": ["/p/"],
    "methods": ["GET"]
  }
]
```

| Field | Meaning |
| --- | --- |
| `name` | Unique label, up to 32 lowercase letters, digits and hyphens. Refusals name it. |
| `hosts` | One or more DNS names. The certificate must cover each one. |
| `address`, `port` | Where the site listens: one private address the VM has (10/8, 172.16/12, 192.168/16, 100.64/10 or fc00::/7, never `0.0.0.0` or `::`), or a loopback address for a site with `overlayUser`, and a port, 443 by default, that no fleet service uses. Sites and OfficerCode on the same address and port share one listener; each hostname may appear once on it. |
| `overlayUser` | Only for a site that an overlay node publishes with its TCP forwarding, such as a [Headscale router](../docs/headscale.md#fleet-service-access): the node's Linux account. The site then listens on loopback, and only that account, root and the operators can reach its port. |
| `upstream` | `stargate` (Stargate's Fleet API; needs `stargate.api`), `dashboard` (Stargate's read-only dashboard), `agentsview`, `cliproxy`, `previews` (the published preview files, served directly), `api` (the Subspace API on this VM; its development sign-in, `/api/v1/auth/dev`, always gets 404, and it sees the name its clients used as `Host`) or the number of another loopback port. A fleet service is named, not given by port. |
| `upstreamHost` | For a numbered loopback upstream, set its `Host` header to one of this site's declared hostnames. HTTP Host and TLS server name must agree. |
| `certificate`, `key` | File names in the secrets directory's `sites/` folder. Certificates come from the operator, for example through DNS-01 elsewhere; the VM runs no ACME. |
| `allow` | Client CIDRs, at least one. Any other source gets 403 and nothing reaches the service. |
| `paths` | Optional path prefixes, such as `/p/`. Other paths get 404. |
| `methods` | Optional methods. Others get 403. `GET` allows `HEAD` too. |
| `readGateway` | Network-only access for proxied upstreams without `management`. Set `sources` (each also in `allow`) and `credential`, a bearer token file in `sites/`. Requests from those sources may use GET, HEAD and OPTIONS. The gateway replaces `Authorization` with the stored bearer token and strips cookies and `X-API-Key`. Other allowed sources use their own credentials. The installer migrates Stargate sites with this setting to [fleet read sessions](../docs/headscale.md#stargate-web-reads). |
| `fleetRead` | Set `fleetId`, `apiOrigin`, `origin` and `credential` to validate fleet read sessions for `stargate` or `agentsview`. Use one site and one HTTPS name per managed service. Set `origin` to the HTTPS origin clients use, including any port the overlay publishes other than 443. Keep the upstream bearer token in `sites/`. See the [fleet service registration procedure](../docs/headscale.md#register-services-and-migrate-a-fleet). |
| `management` | `cliproxy` only. Set `fleetId` and `apiOrigin` to turn on the [paired CLIProxyAPI panel](../docs/headscale.md#cliproxyapi-management). Set `pairedOnly` to `true` to serve only the paired panel and its management requests on this site. |

Sites accept TLS 1.2 and 1.3 over HTTP/1.1 or HTTP/2; HTTP/3 is not offered.
A TLS handshake for a name no site declares is refused, even when a loaded
certificate covers it. A proxied service sees its loopback address as `Host`
by default. The `api` upstream keeps the client's hostname. A numbered
upstream can use `upstreamHost` to supply a fixed hostname.

An operator-supplied loopback gateway may serve several sites after checking
each request's fleet session. Configure `loopbackGateway` in `fleet.json`
with `user` (an existing non-login Linux account), `port` (its numbered
loopback site upstream below 1024), `services` (enabled `stargate` and/or `agentsview`)
and `officers` (IDs of the OpenCode engines it serves). At least one target
is required. Only root and Caddy can reach the gateway port. The account
can open new connections to the selected targets on IPv4 loopback by default.
The operator provisions the gateway and its session checks separately.
The host must require the bind capability for this port so local fleet
accounts cannot replace the listener while the gateway is down.
If the gateway requires stable engine addresses, set optional `enginePorts`
to a map of officer IDs to distinct unused port numbers. Only the gateway's
account can use those IPv4 loopback aliases. The firewall redirects each alias
to that officer's current engine port.

If the gateway validates credentials through a private HTTPS API, set
`loopbackGateway.httpsEgress` to the API's private IP addresses, for example
`["10.20.1.5"]`. This allows the gateway account to use TCP port 443 on those
addresses outside the host and DNS through its configured loopback resolvers.
Keep the gateway's service-level rules aligned with the same destinations and retain
TLS validation against the API hostname. Update the addresses before a change
to the API ingress and reapply the installer to regenerate the firewall.

On a [local demo VM](../INSTALL.md#install-on-a-local-vm), `subspace-setup` adds a `local-demo-api`
site: `api.subspace.test` on `127.0.0.1:18444` for the demo's overlay node.
Its certificate and the local demo's TLS IRC certificate (`irc-tls/cert.pem`)
are issued as 825-day `CA:FALSE` `serverAuth` leaves from one private P-256
root CA in the secrets directory (`local-demo-ca.crt` and `0600`
`local-demo-ca.key`), and each server presents its leaf followed by the root
(Headscale's `control.crt` stays separate). Re-running renews leaves within
30 days of expiry and migrates older separate self-signed API and IRC
certificates onto the shared root automatically, while `install.sh
--local-demo` refreshes the workstation profile's `api_ca_pem` and `irc_ca_pem`
to carry the root certificate.

The dry run and the install refuse a site, naming it and the reason, before
they change anything: an address that is not private or that the VM does not
have, a missing or not owner-only file, a certificate that has expired or does
not cover a host, a key that does not match it, a repeated hostname, an
unknown or switched-off upstream, an empty `allow` list, or a port another
process already listens on (the refusal names that process). Run the dry run
as root so it can name the process.

The installed copies of the site files live in `/etc/subspace-fleet/sites/`,
root's alone, and later runs keep them, with or without a secrets directory.
Replace a certificate or token by putting the new file in the secrets
directory and running setup again; the web server reads each token from its
own file on every request, so it sends only the new token from then on. Run
setup again before a certificate expires. A site's port cannot be 80, Caddy's
HTTP port, and a loopback port that any fleet service has or may have, the
Subspace API's and its agent listener's included, is reached only by naming
the service.

Each site needs its port open: add it to `--allow-port` when the installer
manages the VM firewall, and allow it in the network's own policy from the
same sources as `allow`. The connections the web server's account opens on
the VM go only to the fleet services its sites name, the OfficerCode engines,
the resolvers' DNS and, with a management site or OfficerCode, the addresses
its `apiOrigin` resolves to when the installer runs (run it again if they
change). `./install.sh audit` lists each site listener with its address and
fails one that is not private, or one the web server does not listen on.

A site cannot take private ingress's address and port in the run that removes
private ingress: run `sudo subspace-setup --private-network off` first, then
add the site.

The lockdown's agent isolation, which `subspace-setup` manages, keeps the
Subspace API's port from every account but root, the operators and named
services. After adding or removing an `api` site, run `sudo subspace-setup`
to update the web server's access to the API port.

After preflight, guided setup removes revoked metadata grants from the live
and saved policies before publishing the answers or provisioning fleet
accounts. It stops a running gateway before revoking that gateway's access.
After provisioning, setup checks the complete policy with `nft -c`, saves it
atomically and loads it before starting services. The complete policy adds
the required port and metadata grants. If policy or service cutover fails,
setup stops the gateway and withdraws any new metadata grants from both
policies. A refused preflight leaves the gateway running. SSH confirmation
applies to the inbound firewall only.

Lockdown checks the complete isolation table with nftables before replacing
the saved policy. It then loads that file into the live firewall. If the
live load or boot-unit setup fails, lockdown restores the previous saved
and live policy. On a first install, it removes the new policy on failure.

### NETT officer access

A fleet can opt in to named NETT access for its OpenCode officers. Add a
private site with the `dashboard` upstream and one hostname. Then add this
block to `fleet.json`, using your own WorkOS application and NETT details.

```json
"nettAccess": {
  "site": "stargate",
  "operator": "fleetoperator",
  "passwordHash": "nett-access.bcrypt",
  "apiOrigin": "https://tracker.example.com",
  "organisation": "00000000-0000-4000-8000-000000000022",
  "workosClientId": "client_exampleonly",
  "workosVerificationOrigin": "https://identity.example.com",
  "proofIssue": "OPS-12",
  "officers": {
    "captain-example": "00000000-0000-4000-8000-000000000023"
  }
}
```

`site` names the private dashboard site. If an overlay publishes the dashboard
on a different port, set `origin` to the HTTPS origin used by the browser.
`officers` maps fleet officer IDs
to distinct NETT agent UUIDs. The approver needs permission in NETT to bind
the chosen agent, and each agent must be able to read `proofIssue`.
Use the WorkOS public client ID for device authorisation.
If the access token has a custom issuer, set `workosIssuer` to the exact
issuer URL, including its path or trailing slash if present.

Generate a dedicated bcrypt password hash using
`caddy hash-password --algorithm bcrypt --bcrypt-cost 10` and save the hash
in the secrets directory's `sites/` folder as `nett-access.bcrypt`, mode 600.
Supply the password to Caddy interactively. Use the normal fleet installer
to apply the configuration. The VM needs outbound HTTPS to the configured NETT
API and `api.workos.com`. The operator’s browser needs the WorkOS verification site.

On mobile or desktop, open the private Stargate dashboard and choose
**NETT access**. Sign in with the configured operator account. Select
**Start approvals** for officers who need access, or start one officer at
a time. Follow each **Approve in WorkOS** link and use the displayed code if
asked. Keep the existing approver identity when renewing an officer.
Stargate checks the officer’s named identity and reads the configured issue
after approval. You can close the page while approvals are in progress and
return to see the result.

The officer’s OpenCode engine gets read-only `nett` tools to verify its
identity, read an issue and list issues. Tokens refresh automatically when
WorkOS allows it. A fresh human approval is needed after WorkOS expires or
revokes the renewable session. The VM stores each officer’s credentials
privately. Removing `nettAccess` and re-running the installer removes the
page and tools. Revoke the sessions in WorkOS if the fleet should lose access.

## Configuration reference

| Field | Meaning and default |
| --- | --- |
| `slug`, `name` | Stable fleet ID and display label. Keep the slug fixed on a VM. Use up to 35 lowercase ASCII letters, digits and hyphens, starting with a letter or digit. |
| `officerNames` | `plain` (the example, and what `subspace-setup` writes for a new fleet): each officer's `account` is its `id`, which is also its API agent name and Stargate ID, and a ship channel is `#<captain-id>`. `prefixed`, the default when left out: accounts as written and ship channels `#<slug>-<captain-id>`, as fleets installed before plain names have them. See [Officer names](#officer-names). |
| `rearAdmiral`, `captains[]` | Each has `id`, `name`, an `account` (with `officerNames` plain it may be left out, and is the `id` if given) and optional `channel`, `git`, `githubApp`, `harness`, `memory` (its own [memory limits](#choose-your-own)) and `serviceTokenClientId` (its [API agent record's](#subspace-api-registration) account subject). Captains also take optional `crew`, `crewNames` (each crew slot's [name](#crew-names)), `crewIds` (an installed crew member's ID kept under a new name; needs a Stargate that allows it) and `sessionRoot`: `"workspace"` (the default for a new captain) or `"repository"`, where its sessions start; a pinned root never moves (see [Captain sessions](#captain-sessions)). IDs start with a lowercase letter and use up to 20 lowercase letters, digits and hyphens; `all` and `captain` are reserved. Keep IDs and SASL accounts unique; accounts have at most 32 characters. Choose a slug and captain IDs short enough that each [standard channel](#channels) fits 50 characters. A member's optional `channel` must be its standard channel. An empty captain array is valid; the most is 18, because the rear admiral joins every standard channel and Stargate joins at most 20. |
| Member `git` | Optional `email` and SSH `signingKey` (absolute path to the public key). Provision an agent-owned private key or an SSH agent and register its public signing key with your Git host. The rear admiral and each captain have their own Git identity and workspace under `/var/lib/subspace-fleet/agents/<id>/workspace`. Crew commit with their captain's. |
| Member `slack` | Optional, for an OpenCode officer: its own Slack bot, with `appId`, explicit `users` and `channels`, and `mentionOnly` (default `true`). Tokens go in its [secrets directory](#secrets-directory). The rear admiral's bot pins its root and replaces `stakeholders.slack`. See [Slack for officers](#slack-for-officers). |
| `harness` | Default `{"type":"opencode"}` with each role's [model and effort](#officer-models) (captains `claude-opus-5-6` at `xhigh`, the rear admiral `claude-fable-5-2` at `high`) and the [role's starter permissions](#instructions-permissions-and-toolchains). `family`, `model` and `effort` here apply to both roles; `captain` and `rearAdmiral` blocks, each with `family`, `model`, `effort` and `extraPermissions`, apply to one. Explicit OpenCode V2 rules in `permissions` replace the starter policy; rules in `extraPermissions` (fleet, role and officer, appended in that order) extend whichever applies. Each rule has `action`, `resource`, and `effect` (`allow`, `deny` or `ask`). Applies to the rear admiral and captains. |
| `captainTools` | `standard`, captains code, or `delegate`, captains with crew leave edits, commits and pushes to them and have an open shell with writes refused (see [Instructions, permissions and toolchains](#instructions-permissions-and-toolchains)). Absent means `standard`, as for a fleet installed before the setting; `subspace-setup` and `fleet.example.json` give a new fleet `delegate`. |
| `crew` | Fleet-wide `claude` and `codex` objects with `count` (0 to 10, default 2) and `model`. Guided setup writes `claude-opus-5-6` and `gpt-6.2-sol` on new fleets. A captain's `crew` overrides the fleet values. Crew need at least one repository and an OpenCode captain. See [crew and repositories](#crew-and-repositories). |
| `repositories` | Ordered `{"id", "url", "private"}` objects that every captain checks out, each with an optional one-line `description` (at most 200 characters) and `tracker` (at most 300) for the captains' [workspace instructions](#workspace-instructions), and an optional `check` (one command line, at most 300 characters) that `--verify-toolchains` runs ([Toolchains](#toolchains)). The ID, URL and visibility are fixed once installed; the description, tracker and check may change. See [crew and repositories](#crew-and-repositories). |
| `irc` | `mode` is `remote` or `local`. Remote requires `host` and uses TLS/6697 unless a different port is set. Local binds loopback and can use TLS with `caFile` and the two Compose TLS files. Use `allowedAccounts` for standalone human SASL account grants. The optional `permissionSource` requires [managed IRC permissions](#managed-irc-permissions). `auth` is `certificate` or `password`. See [IRC sign-in](#irc-sign-in). |
| `irc.starbaseChannel`, `irc.commandChannel`, member `channel` | Optional, and only ever the [standard names](#channels): `#<slug>-starbase`, `#<slug>-command`, and Starbase for the rear admiral and `#<id>` for a captain (`#<slug>-<id>` with fleet-prefixed names). Any other name is refused. |
| `irc.advertise` | Optional `host`, `port`, `tls` and `websocketUrl` that the API publishes. Defaults to the IRC endpoint used by the gateway. For a desktop on another machine, advertise an endpoint it can actually reach. |
| `irc.compose` | Local mode only. Defaults to the Subspace repository. Requires a full `ref` and an `operator` account. Optional `repo`, `serverName`, `tlsBind`, `tlsPort` (6697), `tlsCert`, `tlsKey`, `channels` (additional channel names to seed) and `history`: `{"database": "sqlite"}` (the default) or `{"database": "postgresql", "host": …, "port": 5432, "user": "ergo", "name": "ergo_history", "sslMode": "disable", "network": <Docker network that reaches it>}` with `ircHistoryPassword` in the secrets file. `subspace-setup` uses the API's PostgreSQL this way on a single-host fleet. |
| `usageGuard` | On by default. Configure `enabled` and the `claude` and `codex` warning and cutoff percentages. See [Usage guard](#usage-guard). |
| `stargate` | Optional `repo` and `ref`. By default, each upgrade selects the [latest published Stargate release](#stargate-pin) and records its SHA in `resolvedRef`. An explicit `ref` takes precedence. Keep v0.46.0 or newer when the usage guard is enabled. Changes must preserve the OpenCode V2 and IRC configuration contract. Optional `api` (`{"port": 8484}` by default) turns on Stargate's private Fleet API on loopback for the primary gateway. Only root and `operatorUsers` can connect to it. `sudo subspace-fleetctl api-token` prints its bearer token. Its `corsOrigins` default to `subspace://*` and `https://subspace.fleet-console`, the built-in Fleet Console's origin on Windows; list your own instead if you installed the Fleet Console under another Board ID. |
| `dashboard` | `bind` defaults to `127.0.0.1`. `port` defaults to 8070. The listener proxies only the Stargate read-only dashboard socket. |
| `proxy` | Loopback only. `port` defaults to 8317 and `requestRetries` to 2. |
| `agentsview` | Loopback only. `enabled` defaults to `true` and `port` to 8080. See [AgentsView session history](#agentsview-session-history) for PostgreSQL, officer access and the embedding option. With `enabled: false`, the installer skips the download and removes the services from an existing install. Existing session history is kept. Use `subspace-setup --agentsview` or `--no-agentsview` to set the same option in guided setup. |
| `operatorUsers` | Existing Linux usernames that may access the local operator interfaces and model proxy. Root always has access. Defaults to an empty array. |
| `agentEgress` | Extra TCP destinations for officers and their crew. Accepts `HOST:PORT`, `[IPv6]:PORT`, `CIDR:PORT` and `[IPv6-CIDR]:PORT`. Defaults to an empty array. See [Officer egress](#officer-egress). |
| `officerCode` | Optional [private OpenCode Web routes](../docs/headscale.md#officercode) for paired admirals and fleet admins. When configured, the fleet's web server serves one route per OpenCode officer on the given address and port 443. |
| `sites` | Optional [operator sites](#operator-sites): private HTTPS names that the fleet's web server serves in front of fleet services. |
| `toolchains` | mise tool specifications (`node`, `dotnet`, `cargo:cargo-nextest`, `github:example/tool`, ...), each with a version, a list of versions, `false`, or `{"version", "install", "options"}`. `install` is `shared` (root, into `/opt/subspace-fleet/toolchains`; the default) or `user` (each officer's own mise data directory; the default for `rust`, `dotnet` and `yarn` and for the `cargo:`, `npm:`, `gem:`, `pipx:`, `asdf:`, `vfox:` and `conda:` backends, which run third-party code while installing). Node 24 unless `node` is `false`. See [Toolchains](#toolchains). |
| `systemPackages` | Debian package names that apt installs system-wide, such as `["zsh", "libssl-dev"]`. Default none; one taken off the list stays installed. |
| `screenshots` | `true` (the default) installs the [screenshot tools](#screenshots), including Xvfb with keyboard maps and fonts, Playwright with its Chromium, Mermaid and Flint. `false` disables the managed Flint MCP registration and skills and skips visual tool installation. |
| `maintenance` | `mirrorCalendar` (hourly), `toolsCalendar` (weekly), `pruneCalendar` (daily), `logDays` (14) and `worktreeDays` (30). Optional `prekRepositories` and `mbxMinFreeGiB` control [build preparation and recovery](#build-preparation-and-recovery). |
| `memory` | Optional. The engines' [memory and task limits](#memory-limits-and-swap): `max`, `high`, `swapMax` and `tasksMax` for every officer, and in `captain` and `rearAdmiral` blocks for a role; sizes such as `24G`, `none` or `0` for no limit (`swapMax: 0` is no swap), or `auto` for the installer's own value. Without them the installer sizes each engine from the VM's memory and the fleet. `swap` is `auto` (the default: a swap file when the VM has none), a size, or `none` to leave swap alone. `localApi: true` says the Subspace API and its PostgreSQL run on this VM, so the sizing leaves them their room; `subspace-setup` sets it whenever it runs the API here. |
| `medical` | Optional [medical ship](#medical-ship) Sentry polling and IRC alerts. |
| `engineer` | Optional [Chief Engineer](#chief-engineer): `enabled` (default `false`), `account`, `channel`, `checkIntervalSeconds` (300), `model`, `requestAccounts`, `requestUsers` (local Linux accounts, empty by default), and `deploymentRepository`. |
| `usage` | Optional [crew quota](#crew-quota) notices, with a Slack `reportChannel` and provider selection. The rear admiral posts them through `stakeholders.slack` or its own Slack bot, so one of them is required. |
| `sucoReads` | Optional, off by default. [Stage signed Suco reads with optional briefings](suco/README.md) for enrolled OpenCode officers alongside native MCP. |
| `api` | Optional `url` (origin or ending in `/api`), `vmHost`, `fleetApiUrl` (where a desktop reaches the Fleet API, when not through the SSH tunnel; needs `stargate.api`; see [Subspace API registration](#subspace-api-registration)) `initiatives` (array of UUIDs) and `agentUrl` (the API's agent listener on this VM's loopback, such as `http://127.0.0.1:3001`; see [The API's agent listener](#the-apis-agent-listener)), or `enrolment: true` for [a hosted Subspace API](#a-hosted-subspace-api), which excludes `agentUrl` and `apiToken`. HTTPS required except on loopback. The matching `apiToken` needs organisation administrator permissions. With it, the [registration's naming rules](#subspace-api-registration) apply to the rear admiral's name, ship names and accounts. |
| `agentDispatch` | Optional [agent dispatch](#agent-dispatch): `enabled` (default `false`), `pollIntervalSeconds` (120), `answerTimeoutSeconds` (300) and `retryLadderSeconds` (`[3600, 10800, 21600, 43200]`). On, it needs `api`, a captain with crew, an OpenCode rear admiral, and `rearAdmiralApiToken` unless the officers have signed access (`api.enrolment`). |

The mode-0600 secrets JSON has `proxyKey` (a random proxy client key),
`ircPasswords` (map by SASL account: with `irc.auth` `password`, the rear
admiral and each captain; in local mode, also any allowlisted human; crew have
none; officers have none with [certificates](#irc-sign-in)), `ircOperatorPassword`
for local IRC, `ircHistoryPassword` for PostgreSQL IRC history, and optional
`apiToken` (bearer JWT) and `rearAdmiralApiToken` (the rear admiral agent's
bearer JWT, only with [agent dispatch](#agent-dispatch) on).
A named `fleet.json` looks for `fleet.secrets.json` beside it unless
`--secrets` is supplied. Installed copies live in `/etc/subspace-fleet/`. The
gateway receives IRC passwords or certificate bundles and its OpenCode authentication headers, plus
any explicitly enabled integration credentials. Each OpenCode engine has an
independent loopback port and server password.

### Secrets directory

Files that do not belong in either JSON file go in a secrets directory:
`fleet.secrets/` beside `fleet.json`, or `--secrets-dir DIR`. Use owner-only
regular files (mode `0600`) in directories without group or other write
access. Dispatch carries the same layout in its private bundle, and
`subspace-setup` uses `/root/fleet/fleet.secrets/`, beside its
`/root/fleet/fleet.json`. Every file is optional unless the setting in its
row is on.

| Path | Needed for | Installed as |
| --- | --- | --- |
| `<member-id>/github-app.pem` | A member's `githubApp` ([GitHub Apps](#github-apps-per-fleet-member)) | The member's `~/.config/subspace/github-app.pem`, and a root-only copy under `/etc/subspace-fleet/github-apps/` |
| `<member-id>/kubeconfig`, `<member-id>/database-dsn`, `<member-id>/cloud/<name>` | [Read-only cloud access](#read-only-cloud-access) | The member's `~/.config/subspace/cloud/` |
| `<member-id>/slack-app-token`, `<member-id>/slack-bot-token` | An officer's own [Slack bot](#slack-for-officers), or the rear admiral's `stakeholders.slack` | Root-only `/etc/subspace-fleet/extra-secrets.json`; the gateway gets them as `SLACK_APP_TOKEN_<ID>` and `SLACK_BOT_TOKEN_<ID>` (`SLACK_APP_TOKEN` and `SLACK_BOT_TOKEN` for `stakeholders.slack`) |
| `<member-id>/irc-client.pem` | An officer's existing IRC certificate and key, with `irc.auth` `certificate` ([IRC sign-in](#irc-sign-in)); without it the VM generates one | `/etc/subspace-fleet/irc-certs/<member-id>.pem`, owned by the gateway user that serves the officer |
| `medical/sentry-auth-token`, `medical/irc-password` | The [medical ship](#medical-ship) | Root-only files that systemd gives its service |
| `fleet-engineer/irc-password` | The [Chief Engineer](#chief-engineer) on remote IRC | Root-only `/etc/subspace-fleet/extra-secrets.json`, and `/etc/subspace-fleet/engineer.json` for its account |
| `proxy-management-key` | [Crew quota](#crew-quota) notices and direct polling for the [usage guard](#usage-guard) | The supplied key is cached in root-only `/etc/subspace-fleet/extra-secrets.json`. Direct pollers read it from `quota-management-key` in the gateway's home. Snapshot mode uses a separate installer-generated `/etc/subspace-fleet/quota-management-key`, owned by the proxy user with mode `0600`. |
| `sites/<file>` | The certificates, keys and read-gateway tokens that [operator sites](#operator-sites) name | Root-only `/etc/subspace-fleet/sites/<file>`; the web server gets copies of the certificates and keys, and each token as a file it reads per request |
| `subspace-enrolment-token` | [A hosted Subspace API](#a-hosted-subspace-api) (`api.enrolment`): the fleet's `senr1.` enrolment token | Root-only `/etc/subspace-fleet/extra-secrets.json`, and the gateway user's `/var/lib/subspace-fleet/gateway/subspace-enrolment-token` (mode `0600`) |

Upgrades without a secrets directory keep the installed copies, and
`--prune-secrets` with a secrets directory removes the installed cloud
files, App keys and Slack tokens that it and the configuration no longer
name. An installed IRC certificate is kept with or without the directory.

`subspace-setup` keeps two more inputs of its own, outside the secrets
directory, for an [existing PostgreSQL](#an-existing-postgresql):
`/root/fleet/database-url`, root's alone with mode `0600`, and the optional
`/root/fleet/database-ca.pem`. The host installers copy them there from
`--database-url-file` and `--database-ca-file`.

### Optional settings

This fragment of a `fleet.json` adds this page's optional settings to the
example: repository notes, a captain's `sessionRoot` and Slack bots for the
rear admiral and the captain. Leave out any of them. Each bot needs its two
token files in the [secrets directory](#secrets-directory), here
`fleet.secrets/atlas/` and `fleet.secrets/ouzel/`. The captain's
`sessionRoot` names the default, which a captain already pinned in its first
repository cannot take. With an IRC server that cannot take
certificates, set `"auth": "password"` and add `ircPasswords` to the
secrets file. An [existing PostgreSQL](#an-existing-postgresql) for the API
is a `subspace-setup` option, not part of this file.

```json
{
  "rearAdmiral": {
    "id": "atlas", "name": "Atlas",
    "slack": { "appId": "A0EXAMPLE01", "users": ["U0EXAMPLE01"], "channels": ["C0EXAMPLE01"] }
  },
  "captains": [
    {
      "id": "ouzel", "name": "Ouzel",
      "crewNames": { "claude-1": "Rigel", "claude-2": "Deneb", "codex-1": "Mira", "codex-2": "Sirius" },
      "sessionRoot": "workspace",
      "slack": { "appId": "A0EXAMPLE02", "users": ["U0EXAMPLE01"], "channels": ["C0EXAMPLE02"], "mentionOnly": true }
    }
  ],
  "repositories": [
    {
      "id": "project", "url": "https://github.com/example/project.git",
      "description": "The example service.",
      "tracker": "Example issues at https://tracker.example.com/project"
    }
  ],
  "irc": { "mode": "remote", "host": "irc.example.com", "allowedAccounts": ["operator"], "auth": "certificate" }
}
```

## Operate a fleet

```sh
sudo subspace-fleetctl attach ouzel
sudo journalctl --namespace=subspace-fleet -u subspace-fleet-gateway.service -f
ssh -N -L 8070:127.0.0.1:8070 -L 8080:127.0.0.1:8080 operator@fleet.example.com
```

Omit the `8080` forwarding option if you disabled AgentsView. The host
installer's `tunnel` command forwards only the configured services.

`sudo subspace-fleetctl api-token` prints the Stargate Fleet API token for a
desktop or other operator client when `stargate.api` is set.

`attach` allocates a PTY, creates or reuses the selected rear admiral's or
captain's tmux session and connects its OpenCode TUI to its own server.
Crew sessions live on their captain's server: attach to the captain and open
them from the session list. Do not type into a session while Stargate or a
crew task is using it. Use the dashboard on
`http://127.0.0.1:8070` and AgentsView on `http://127.0.0.1:8080` through
the tunnel. These pages can show prompts, tool output and private code.
Add the SSH account to `operatorUsers` before opening a tunnel. To reach
them by a private HTTPS name instead, declare an [operator site](#operator-sites).

The installer loads its own `inet subspace_fleet` nftables table before
starting fleet services. Its socket UID rules let root and the listed
operators reach the dashboard and AgentsView. The web server can reach
the services its sites proxy. The rear admiral's and captains' Linux
users, which their crew share, and Stargate can also reach CLIProxyAPI.
In snapshot mode, the firewall also allows the proxy user's UID for the
quota collector. CLIProxyAPI requires its client key and a distinct key
for enabled management access. The firewall rejects connections to those
service ports from other interfaces.

Each OpenCode engine port allows its officer's Linux user (shared with its
crew), the shared Stargate gateway, and root. The web server's Linux user
can also reach engines it proxies for OfficerCode. Other officers and
operator accounts cannot connect directly. These rules cover `127.0.0.1`
and `::1`, and the engine still requires its server password. With service
activation enabled, the installer reloads the table on an unchanged re-run
and replaces it on an update. Saved ports for inactive engines remain
reserved for those engines. The VM audit checks that the live fleet output
chain matches the generated firewall policy in rule order and that each
configured engine has IPv4 and IPv6 loopback rules.
Keep this table when reloading a site-managed firewall. Apply your site's
SSH and deliberate IRC listener policy separately, including Docker-published
ports.

The API integration looks up the fleet by slug and creates or patches its
registration, with its ships and officers (see
[Subspace API registration](#subspace-api-registration)). After startup it
assigns each listed initiative that belongs to no fleet, and leaves one that
another fleet has where it is, saying so: `assign` moves it. An API failure
leaves the fleet running and can be retried independently.

```sh
sudo subspace-fleetctl register
sudo subspace-fleetctl assign 00000000-0000-0000-0000-000000000000 example-fleet
sudo subspace-fleetctl assign 00000000-0000-0000-0000-000000000000 none
```

Removing an initiative from the config leaves its current assignment in place.
To change an assignment, also update any fleet configs that still claim it.

### Officer egress

Guided setup also restricts private egress for each officer's Linux user,
including its crew. The rules cover RFC 1918, carrier-grade NAT and IPv4
link-local ranges, plus IPv6 unique-local and link-local ranges. The VM's
configured DNS resolvers remain reachable. Set extra TCP destinations in
`agentEgress` or pass `subspace-setup --agent-egress DESTINATION`. Repeat the
flag to replace the saved list with several entries. Use `--agent-egress ''`
to clear the list. The installer renders these officer rules separately from
the loopback gateway's target ports.

Use `HOST:PORT` for a hostname or IPv4 address and `[IPv6]:PORT` for a literal
IPv6 address. Re-run setup when a hostname's destination addresses change.
Use a CIDR such as `10.42.0.0/24:5432` or `[fd12:3456::/64]:443` to allow a
whole network on one TCP port. Quote bracketed entries on the command line.
CIDRs require a numeric prefix length and a network address with all host bits
clear. Ports must be between 1 and 65535.

To keep subnet allowances from exposing cloud instance credentials, a CIDR
must exclude the IPv4 link-local range `169.254.0.0/16` and the known metadata
addresses outside it (`100.100.100.200`, `fd00:42::42`, `fd00:a9fe:a9fe::1`,
`fd00:c1::a9fe:a9fe`, `fd00:ec2::254`, `fd20:ce::254` and `fe80::a9fe:a9fe`). The
single-address CIDR `169.254.169.254/32` explicitly allows that destination on
the chosen TCP port in the fleet egress table. When VM metadata protection is
enabled, its separate isolation table still reserves metadata access for
root, operators and configured metadata users. The table checks metadata
before the operator-only port rules. DNS on port 53 at `fd20:ce::254`
skips the metadata restriction and still goes through the port rules.

The shared Stargate gateway keeps its IRC and API routes. A native Claude
gateway shares its officer's Linux user and retains access to its configured
IRC endpoint. `./install.sh audit` checks that each officer is covered.

### Maintenance

The mirror service refreshes public refs and the rear admiral's reference
checkouts. It leaves active captain and crew branches in place. The tool
service updates the [toolchains](#toolchains) within their configured versions
or channels: the shared ones as root, the per-user ones as each officer.
The prune service vacuums archived fleet service journals and Git records of
missing worktrees. Existing worktree directories and journals outside the
fleet's namespace are retained. Set any calendar to `false` to disable its
timer, or use a systemd calendar expression. Inspect the schedule with
`systemctl list-timers 'subspace-fleet-*'` and service logs with
`journalctl --namespace=subspace-fleet`.

### Planned restarts and reboots

A service keeps using an old shared library until it restarts, and a restart
cuts off whatever its agents are doing. These commands go ahead only when
nobody is working:

```sh
sudo subspace-fleetctl restart --wait 60
sudo subspace-fleetctl restart subspace-fleet-engine-ouzel.service
sudo subspace-fleetctl reboot --wait 60
```

`restart` takes the running fleet services you name, or all of them if you
name none. It leaves out units that only run a setup step, such as the
firewall's. The Stargate gateways always restart too. `reboot` restarts the
VM. Both commands:

1. Take both [installer locks](#installer-locks), so no installation,
   maintenance job or repair runs at the same time.
2. Check that the fleet is idle. An active or queued fleet job, a working
   officer or crew member, a Chief Engineer session, an active OpenCode
   session, an open form or permission prompt, or a reply still being
   delivered counts as work. So does a service that does not answer.
3. Hold new work for the gateways and every officer, then check again.
4. Stop the gateways.

`restart` then restarts the other services in their systemd order, and checks
that they stay up and that every engine answers. Last, it starts the gateways,
checks them and the Fleet API's ships, and lets work in again. After a
`reboot`, the same checks run once the VM is back.

If the fleet is busy, the command changes nothing, says why and exits with
status 75. With `--wait` it tries again for that many minutes first. Someone
typing directly into an OpenCode session is not held, so ask people to stay
out of attached sessions during a restart.

If a running service does not stay up while it is checked beforehand, the
command also changes nothing, but exits with status 1 and does not try again.
A service that has already stopped, or is between crashes, may be left out, so
look for one first:

```sh
systemctl list-units --all --state=failed,activating 'subspace-*'
```

**If a check fails once the gateways are stopped**, they stay stopped so that
no new requests reach agents on a broken fleet. A running engine can still tell
its captain that crew work has finished, which may start a turn. The file
`/var/lib/subspace-fleet/restart.json` lists the units to check. While it
exists, even after a reboot, no gateway starts, except while `restart` or
`resume` is checking it. Fix the service the command named, then run:

```sh
sudo subspace-fleetctl resume
```

`resume` starts whatever is still stopped, repeats the checks and lets work in.
It restarts nothing that is already running, so if the restart itself was
refused or interrupted, run `restart` or `reboot` again afterwards. Running the
installer again also works, because the installer restarts and checks the fleet
itself. By default, that also moves Stargate to its
[latest release](#stargate-pin). The Chief Engineer, when enabled, sees the
stopped gateways as a fault and may reapply the installer. To start the fleet
without the checks, delete `restart.json` and start the gateway units listed in
`/etc/subspace-fleet/units`.

**After a reboot**, `subspace-fleet-resume.service` runs `resume` for you. The
gateways stay stopped until it passes. Follow it with
`journalctl -u subspace-fleet-resume.service`. A reboot you start another way
is not held or checked.

On Ubuntu, `needrestart` normally restarts services by itself after a package
update. The installer adds `/etc/needrestart/conf.d/subspace-fleet.conf`, which
stops it doing so for units whose names start with `subspace-`. It still lists
them as needing a restart (`sudo needrestart -r l`), and other services are
unaffected. Check that list after library updates, because a listed service
runs the old library until you restart it. `subspace-fleetctl restart` covers
the services of this fleet. Restart any other `subspace-` unit with
`systemctl`, or reboot.

## Dispatch, upgrade and uninstall

Create an inventory like [inventory.example.json](inventory.example.json).
Paths are relative to the inventory file. Dispatch expects known SSH host
keys, key-based login, and a site-managed account authorised to run the
installer via non-interactive sudo.

```sh
./dispatch.sh inventory.json --parallel 4 --dry-run
./dispatch.sh inventory.json --parallel 4
sudo ./install.sh upgrade
sudo ./install.sh upgrade --config ~/fleet.json
sudo ./install.sh upgrade --config ~/fleet.json --secrets-dir ~/fleet.secrets --prune-secrets
sudo ./install.sh uninstall
```

Dispatch streams the installer and private config to a temporary remote
directory over SSH, cleans it up on exit and returns failure if any host
fails. Each run has a new private log directory, with one log per host.
It ships only required files from `subspace-installer/`, not the optional
API skill from the sibling `agent-skills/` tree. On Engineer-enabled fleets,
the bootstrap must have the same optional files as the incoming payload.
If the bootstrap includes the skill, use guided setup to upgrade with the
full payload rather than dispatching a required-files-only install.
Re-running with identical inputs leaves binaries, units, workspaces and
pinned captain sessions in place. An external config without a companion
secrets JSON can reuse the installed JSON on upgrade. Pass an updated secrets
JSON when adding or removing the rear admiral or a captain. Crew need no IRC
passwords; their roster is fixed once the captain's session is pinned (see
[crew and repositories](#crew-and-repositories)). Update a source SHA or run
a newer installer to upgrade the runtime pins in
[releases.tsv](lib/releases.tsv), which include Mesij for Stargate's crew
mail. Schedule upgrades during an operator
maintenance window since changes restart fleet services. Removed captains'
services stop and their workspaces and queues remain on disk.

Uninstall disables and removes the fleet units, stops local IRC, and removes
the installed programs. It preserves Linux accounts, Git workspaces and crew
worktrees, crew state, pinned session records, API registrations, config,
OAuth sessions, and the Docker volume. Back up
`/etc/subspace-fleet/` and `/var/lib/subspace-fleet/` and, for local IRC,
the Ergo volume. Keep backups private. The installer leaves OS packages in
place.

### Upgrade notes

Run the upgrade with `--dry-run` first. The installer checks every
setting together before it changes the fleet, in the dry run and the real
run alike, so when an upgrade introduces several new settings at once and
one is refused, none of them is applied.

- **Chief Engineer reapply state.** A manual move does not migrate pending
  journal rows or receipts. Hand-editing `stateDir` or `fleetConfig` in
  `engineer.json` while a reapply is queued is unsupported.

- **One web server.** Previews and OfficerCode move into one Caddy service,
  `subspace-fleet-web`, which also serves [operator sites](#operator-sites).
  The `preview` and `officer-code` services are retired. `officerCode`'s
  `proxyPort` and `proxyUser`, `mockupPreviews.proxyUser` and
  `--preview-proxy-user` are gone and refused: they let a second web server
  in front of Caddy. Move each name that server serves into `sites`, give
  `officerCode` its `tlsCertificate` and `tlsPrivateKey`, stop and remove the
  other server, and then upgrade. The `./install.sh cliproxy-management`
  command is gone too; a `cliproxy` site with `management` replaces it.
  After adding or removing an `api` site, upgrade with `sudo subspace-setup`
  so the lockdown's exception for the API's port follows (see
  [Operator sites](#operator-sites)).

- **Screenshot tools on every fleet VM.** The next run of an existing fleet
  installs the [screenshot tools](#screenshots): Xvfb, `x11-xkb-utils`,
  fonts and the browser's libraries from apt, Node 24 into the shared store
  if it has not got that version, Playwright into `/opt/subspace-fleet/playwright`
  and its Chromium into `/opt/subspace-fleet/browsers` (several hundred
  megabytes), and `playwright` and `mermaid-render` on the officers' `PATH`. The dry run lists
  what it adds. `"screenshots": false` in `fleet.json` leaves them out.
- **Memory limits and swap.** The upgrade gives every officer's engine
  [memory and task limits](#memory-limits-and-swap) sized for the VM, with
  `OOMPolicy=continue`, and restarts the engines with them, as any changed
  unit does. A VM with no swap gets a swap file. Read the dry run's
  `Memory:` and `Swap:` lines first. Limits you set by hand with
  `systemctl set-property` or a drop-in keep winning; the dry run lists each
  one beside the installer's value and gives the commands that hand it over,
  and an existing swap file or partition stays as it is. To keep a fleet
  without memory caps, set them to `none` (`subspace-setup
  --captain-memory none --rear-admiral-memory none`), and `memory.swap` to
  `none` (`--swap none`) to keep the VM without swap.
- **Officers call the tracker's REST route as `subspace-request`.** On a
  fleet with a hosted API, officers' instructions now name
  `subspace-request` instead of the long Stargate command. The starter
  policy allows it. A fleet whose `harness.permissions` is written by hand
  and denies by default must add
  `{"action": "shell", "resource": "subspace-request *", "effect": "allow"}`,
  or its officers lose that route (the `subspace_*` tools are unaffected).
- **IRC certificates are the default for a remote server (breaking).** A
  remote fleet whose secrets file has IRC passwords for its rear admiral or
  captains, and whose `fleet.json` does not set `irc.auth`, is refused until
  you either add `"auth": "password"` under `irc` or move to certificates
  ([IRC sign-in](#irc-sign-in)). To move without a gap, remove the
  officers' `ircPasswords` entries from your copy of the secrets file and
  supply bundles you generated yourself, dry-run to print their
  fingerprints, bind them on the server, then upgrade; "Keep passwords"
  under IRC sign-in has the steps. Local IRC keeps
  passwords. `subspace-setup` keeps passwords for a remote fleet it set up
  before, and writes `"auth": "password"` on its next run, so upgrade those
  fleets through setup (or the host installer), not with the fleet
  installer and the installed inputs alone; `--irc-auth certificate` moves
  one to certificates.
- **Captains start in their workspace.** Only new captains: a pinned root
  never moves, and an installed captain keeps its root until its
  `sessionRoot` moves it ([Captain sessions](#captain-sessions)). Asking a
  pinned captain to move is refused before anything else in the run
  applies.
- **Slack bots for officers.** A rear admiral's new bot pins its root on
  that run, which fixes its first repository; a captain's bot joins
  whatever root its IRC registration has, so a captain kept in its first
  repository is served there on both transports. Supply both tokens for
  every bot first: a missing one stops the run.
- **An existing PostgreSQL** is a `subspace-setup` setting, kept in its
  answers; it changes nothing in the fleet installer's inputs and combines
  with any of the above.
- **Toolchains and the engine environment.** A re-run gives every OpenCode
  engine, and every Claude Agent SDK officer's gateway, the
  [toolchain environment](#toolchains): its own mise data directory, the shared
  store as mise's system data directory, trusted mise configuration in its
  workspace and worktrees, `TMPDIR=/tmp/ss-<id>` and, with .NET, `DOTNET_ROOT`.
  The engine units, and a Claude Agent SDK officer's gateway unit, no longer
  set `PATH` and mise's variables themselves; their settings files do.
  `toolchains` values keep their meaning, with one change: `rust` (and any
  `cargo:` tool) now installs per officer, so the first run installs it once
  for each officer's user, and a shared copy in `/opt/subspace-fleet/toolchains`
  stays there unused (set `"install": "shared"` to keep using it). A fleet set up with
  `subspace-setup` records its toolchains on the next run, in
  `/root/fleet/toolchains.json`, and proposes nothing unless it asks with
  `--toolchains derive`.

  **A fleet whose tools were installed by hand.** Write what is installed into
  the configuration, and the installer adopts it without reinstalling: mise
  skips a `tool@version` it finds installed in the shared store or in the
  officer's `~/.local/share/mise`, and apt skips an installed package. Then
  take away the hand-made engine environment, which the installer's replaces,
  before the run that restarts the engines:

  ```sh
  sudo ls /opt/subspace-fleet/toolchains/installs     # the shared tools, one directory per version
  sudo ls /var/lib/subspace-fleet/agents/<id>/.local/share/mise/installs   # an officer's own
  sudo subspace-setup --dry-run --toolchains derive   # what the repositories ask for, and what is installed
  sudo subspace-setup --dry-run --toolchains 'node@22.11.0,dotnet@8.0.404,pnpm@9.12.3,rust@1.99.0' \
    --system-packages zsh,clang,pkg-config            # each item should say installed
  systemctl cat 'subspace-fleet-engine-*.service'     # shows each drop-in and the ExecStart it sets
  sudo rm /etc/systemd/system/subspace-fleet-engine-<id>.service.d/<the hand-made one>.conf
  sudo systemctl daemon-reload
  sudo subspace-setup --toolchains 'node@22.11.0,dotnet@8.0.404,pnpm@9.12.3,rust@1.99.0' \
    --system-packages zsh,clang,pkg-config
  ```

  Remove only the drop-ins, and the wrapper script one of them names, that set
  the engines' `PATH`, mise variables, `TMPDIR` or `DOTNET_ROOT` or replace
  their `ExecStart`; a drop-in left in place overrides the installer's
  environment. Use the versions the installed directories show, exactly: a
  request such as `22` where `22.11.0` is installed may install a newer 22. A
  tool installed by hand into another directory than these is installed again.
  .NET is per user by default: a .NET SDK installed by hand into the shared
  store stays in use only if `fleet.json` marks it shared
  (`"dotnet": {"version": "8.0.404", "install": "shared"}`, then `sudo
  subspace-setup`, which records the change); otherwise each officer installs
  its own.
  With the fleet installer alone, write the same into `toolchains` and
  `systemPackages` in `fleet.json` and run `sudo ./install.sh upgrade --config
  ~/fleet.json --dry-run` first.
- **Captain policies.** A fleet without `captainTools` keeps the standard
  policy. Captains with crew may now read their crew's worktrees, and with a
  hosted API every officer may run `subspace-request`. A delegate fleet's
  captains trade their allowlist for the open shell with writes refused
  ([Instructions, permissions and toolchains](#instructions-permissions-and-toolchains)).
  An officer with a hand-written `harness.permissions` keeps it. To move
  captains from one to the starter policy, remove it, keep any rule you
  still need in `harness.extraPermissions`, and check the dry run's policy
  changes, as root:

  ```sh
  sudo cp -p /root/fleet/fleet.json /root/fleet/fleet.json.before-starter-policy
  sudo sh -c 'jq "del(.harness.permissions, .captains[].harness.permissions)" \
    /root/fleet/fleet.json.before-starter-policy > /root/fleet/fleet.json'
  sudo subspace-setup --dry-run
  sudo subspace-setup
  ```

  A fleet-wide `harness.permissions` applies to the rear admiral too, so
  removing it returns the rear admiral to its starter policy as well. With
  the fleet installer alone, edit your `fleet.json` the same way and run
  `sudo ./install.sh upgrade --config ~/fleet.json --dry-run`.

### Restore without the network

`install.sh upgrade --restore FILE` puts back a version that was installed
before, from what is on the VM, without refreshing any repository. It is for
the Chief Engineer's restore of a failed update, which runs the captured
version's installer with its saved settings; an operator does not need it.
The settings are whatever `--config` and `--secrets` pass, as in any upgrade.

- **What it refuses.** Any other action or mode: `install`, `uninstall`, a dry
  run, `--reapply`, `--no-systemd`, `--stargate-checkout`, `--prune-secrets`,
  `--verify-toolchains`, `prepare-stargate` and `apply-prepared`. A refusal
  comes before the installer reads or changes anything.
- **The file.** Small strict JSON, written by the restore unit: a version
  number, the SHA-256 of the running installer's payload manifest, and the
  Stargate build to use (repository, commit, the build's directory under the
  installed sources and the SHA-256 of its build receipt, taken at capture).
  It must be a regular file of root's that only root can write, in
  directories of root's that only root can write, reached through no link,
  and at most 4 KiB. The installer checks it, and that the named build is on
  disk and matches its receipt, before it takes its lock, and again under the
  lock. A file that is missing, malformed, unprotected or for another
  installer version stops the run before any change, with a fixed message
  that never quotes the file. A build that disappears while the installer
  waits for its lock is refused by the check under the lock, which comes
  after the Engineer's request list may already have been narrowed.
- **Repositories.** None of the installer's own steps reads a repository's
  URL, though a checkout's own hooks and filters, such as Git LFS, still run
  and can use the network, within the time limit. Mirrors and checkouts
  are used as they are on disk. A missing reference or checkout is cloned
  only from a mirror on disk, never from its URL; one that cannot be is
  reported. An officer's or crew member's checkout that fails (a changed
  origin, a broken checkout, a hook that fails or waits) is left as it is
  and reported, and the rest is prepared. Each of their steps has a time
  limit; after one runs out, the rest of that officer's steps are skipped
  for the run, and reported. The maintenance timer, where it is configured,
  later refreshes only the mirrors and reference checkouts.
- **Officers.** The Engineer's request list keeps only the people on both the
  current and the saved list, as a reapply does. An officer whose engine
  does not start, or whose engine restart systemd refuses, is named in a
  warning, and the rest of the fleet starts. So is a captain whose root
  session cannot be pinned. A failed `fleetctl register` is a warning too.
  An engine that starts but never answers can hold up the gateway's fleet
  state. If that state does not arrive within the usual 30 seconds, the
  gateways still pass, with one fixed warning, when each runs the selected
  Stargate build, the dashboard socket is its own, the main gateway answers
  its own page, and the fleet state times out (or gets Stargate's 503 for
  too many waiting requests) rather than failing. That must hold for at
  least 10 seconds from the first such reading, with no gateway's main
  process changed, and again at a last reading. An error in between starts
  the 10 seconds again. Passing this check completes the restore; the
  warning says to restart the stuck engine. The whole check takes about 55
  seconds at most. Every other unit and step still stops the run as in an
  upgrade.
- **What it reports.** One fixed line for each part it skipped or left as
  it was, with the repository and the officer or crew member, and for each
  officer who cannot start without it. Nothing an officer controls, such as
  a URL, a path from a checkout or Git's output, reaches that report. Output
  from tools in later steps can still appear in the run's log.
- **Known limits.** A restore still needs the network for a remote IRC
  server with Fleet Audit, whose channel modes it checks, and for whatever
  is not on disk: system packages that are not installed, release tools that
  are missing or at another version, Docker, the local IRC checkout and
  image, and Impeccable. A Stargate build missing from disk when the run
  starts stops it before any change. A toolchain that cannot be installed is a warning, and
  what is on disk stays.

## Stargate pin

Guided setup and direct installs follow the latest stable public Stargate
release on each install and upgrade. The VM needs HTTPS access to
`api.github.com` and `github.com`. It reads GitHub’s latest published release,
requires a stable `vX.Y.Z` tag and resolves it to a full commit SHA. Setup
checks that the fetched tag still points to that commit, checks the selected
checkout for the capabilities the fleet needs and installs that checkout.
If discovery or validation fails, setup stops before switching the gateway.
A separate dry run can select a different release if one appears before
the real run.

Guided setup saves `latest` in its answers and the chosen SHA in
`stargate.resolvedRef` in `fleet.json`. Direct installs without `stargate.ref`
also write `resolvedRef` to the installed configuration. Repairs and restores
reuse that commit. To freeze a version, pass `--stargate-ref <full commit SHA>`
or set `stargate.ref` in a hand-written configuration. Older guided installs
saved a fixed `ref` even for automatic choices. To start following releases
on those fleets, pass `--stargate-ref latest` once.

To install or switch to a private fork, pass
`--stargate-repo https://git.example.com/team/stargate.git` and
`--stargate-ref <full commit SHA>` to `subspace-setup`. Configure Git access
for the installer on the VM and keep credentials out of the URL. Only the
public repository supports `latest`. A private fetch failure stops setup.
For a legacy direct install that named only a fork, the installer records
the verified running commit as an explicit pin on upgrade or repair. If it
cannot verify the running commit, set `stargate.ref` explicitly. A restore
uses the verified commit in the restore record.
Guided setup requires `--stargate-ref <full commit SHA>` to pin a fork. The
installer verifies a changed repository even when the commit is already cached.
It publishes each repository and commit in its own checkout. A same-commit
switch leaves the previous checkout, release tag and source receipt untouched.
Guided setup stages its verified source, has `install.sh prepare-stargate`
check and build it into a private stage, and later applies that stage with
only the local API's new values; the dry run uses `--stargate-checkout DIR`.
A built generation's receipt, which lists its dependency files, may be at
most 16 MiB (about three times a current one): prepare refuses a revision
whose receipt would be larger, as later checks of the generation would.

The Chief Engineer's source inventory requests Git filters when checking
upstream ancestry. GitHub supports them, but filtering is best effort:
another HTTPS server may send an unfiltered pack. Each fetch has a
120-second deadline, not a byte limit. `--no-fetch` leaves upstream ancestry
unknown and reports local evidence only.

## Initiative repository checkouts

On an enrolled OpenCode fleet with the Stargate Fleet API enabled, an operator
can add a `fleetCheckout` block to its fleet definition:

```json
{
  "fleetCheckout": {
    "defaultRepository": "existing-default",
    "calendar": "*-*-* 03:00:00"
  }
}
```

Set `defaultRepository` to the first repository in the operator's
`repositories` list. Choose a maintenance time when the fleet is normally
idle. Upgrade the Stargate gateway on each fleet before sharing an initiative that
uses automatic offers. On fleets with an explicit old pin, run setup with
`--stargate-ref latest` to select the compatible source.
An organisation administrator can assign fleets and enable repository
checkout in Subspace Web under **Admin → Initiatives**. The fleet
reads the distinct enabled repositories from its assigned initiatives through
the rear admiral's signing proxy, and uses the installed GitHub Apps for
private clones and existing GitHub operations. An operator must grant any
missing GitHub App access.

The maintenance timer adds checkouts and worktrees. Stargate holds new work
while the existing work drains. The installer reloads the gateway and engines,
then verifies their crew mappings before releasing the drain. If the new
configuration fails to start, it attempts to restore the previous registry
and configuration. A rolled-back checkout list waits for a list or Stargate
revision change before retrying. Busy fleets retry at the next configured time.
Checkout results appear under **Admin → Fleets → Fleet activity**. Filter by fleet,
outcome or repository. The systemd journal retains the detailed installer
output.

Enabling another repository cannot select it as the default. Turning off checkout in admin stops future
provisioning. To take a repository out of a fleet that already received it,
also remove its entry from `/etc/subspace-fleet/fleet-checkouts.json`, with
the timer stopped, and rerun the installer. Existing Git checkouts and
worktrees need separate manual removal. Stop the checkout timer and remove
the `fleetCheckout` block before reverting to an older installer.

## Fleet jobs

The installer adds `fleet-job` to `/opt/subspace-fleet/bin`. It runs a heavy
check, build or push under the fleet lock, the same `flock` on
`/opt/subspace-fleet` as `flock -n -E 75 --close /opt/subspace-fleet`, and
records it in a job ledger:

- `fleet-job run --label check:desktop [--ship-lock NAME] [--wait | --no-wait]
  [--timeout SECONDS] [--detach] -- COMMAND…` takes the ship lock, if named,
  then the fleet lock, so a job never holds the fleet lock while it waits for
  its ship. A job that times out or stops before it starts releases every lock
  it took. A busy lock waits under `sharedBuildCapacity` `flock` and exits 75
  under `coordinated`, unless `--wait` or `--no-wait` says otherwise.
- `fleet-job push --repo KEY --branch NAME --head SHA [--remote NAME]` skips a
  head that already landed, refuses a remote that has moved elsewhere, and
  pushes exactly that SHA with the normal hooks from a clean checkout of the
  branch at that head. It needs the remote's single push URL, after URL
  rewriting and the caller's own Git configuration, and refuses one that
  rewriting would change again or that is also a remote's name. The push goes
  by the remote's name, so the hooks receive that name and the checked URL
  (`PRE_COMMIT_REMOTE_NAME` and `PRE_COMMIT_REMOTE_URL` under prek), through a
  pre-push hook that refuses any other URL and then runs the checkout's own.
  The push reads the checkout once before it starts: the branch, HEAD, the
  index, tracked changes and untracked files. That snapshot must be clean and
  at the head, and if the checkout differs from it when the push ends, the
  push is recorded `failed` (`checkout-changed-during-push`) with the remote
  SHA it read back, as its hooks did not check that commit; run them again.
  The push sends that one ref and nothing else, whatever the configuration
  says: no following tags, submodules, signed push, push options, mirror,
  configured `receivepack` command or remote helper, and only over HTTPS, SSH
  or local paths (`GIT_ALLOW_PROTOCOL`, whatever `protocol.*` says), following
  no HTTP redirect; the checkout's own pre-push hook runs with the caller's
  `GIT_ALLOW_PROTOCOL`, or none. The URL check reads the URL, not the network:
  the officer's SSH configuration (`Host` mappings, `core.sshCommand`,
  `GIT_SSH_COMMAND`) is trusted, and where SSH really connects is not checked.
  Do not change a checkout while a push from it runs. The checkout's lock,
  taken before the others, only keeps a second `fleet-job push` from that
  checkout waiting (or exiting 75 with `--no-wait`); it does not stop edits,
  commits or other Git commands there. `--signed` is refused for now:
  Stargate's signed adapter publishes the checkout's HEAD, not an expected
  head, so use `subspace-github-officer push` directly until it takes one.
- `fleet-job status [--json] [--since HOURS]` shows the running job, then the
  waiting jobs in the order they joined the queue, then the jobs that ended in
  the last 24 hours (or `--since`), however they ended: finished, failed,
  skipped, refused, left the queue or interrupted, each with its reason, exit
  status and, for a push, the remote's SHA as the push recorded it, when they
  are known. The text lists the ten most recent, with the SHA's first twelve
  characters, and says how many it left out; `--json` lists every one, with the
  SHA in full. The rear admiral may run only this verb.

A detached supervisor runs each job, so the job finishes if the shell that
started it ends. When the job ends or is stopped, the supervisor stops the
job's whole process group and waits for it before it releases its locks; a
process that left the group with `setsid`, or a job whose supervisor was
killed with `SIGKILL`, can outlive it. Its output goes to a private log in the officer's home. A job
can report its current step by appending a step name, as a line, to the file
`FLEET_JOB_EVENTS` names. Each officer writes its own directory under
`/var/lib/subspace-fleet/jobs/`, owned by it in the `ss-fleet-jobs` group
that every officer's engine, or Claude Agent SDK gateway, joins: directories
0750, files 0640. The ledger records labels, repository keys, branches,
heads, steps, exit statuses and times, never command lines, environment or
output. Each record is written whole, as JSON with no trailing line feed,
into a temporary file that is synced and renamed over the record, and then
the directory is synced. A step is advisory: one the ledger cannot take is
noted in the job's log and the job runs on. The first stop signal wins, and
the supervisor exits with it however recording the ending goes.

## Verification

On a fleet with the Stargate Fleet API enabled, an OpenCode rear admiral can
run `subspace-crew-mapping` for all configured OpenCode captains or
`subspace-crew-mapping <ship-id>` for one ship. A null project is the crew's
default. The command shows live checkout readiness through a private socket.

From the repository root, run
`shellcheck subspace-installer/*.sh subspace-installer/tests/*.sh` and
`subspace-installer/tests/smoke.sh`. The Ubuntu container installs pinned
binaries, checks rendered units, exercises a second no-op install, and runs
the application processes against local fixtures without model calls. It
pins the captain's root session on its running engine and checks both
Stargate pins, that crew have no Linux user, engine or IRC registration, and
one worktree per repository per crew member under the captain. It also checks
credential ownership and mode, and local Ergo channel seed generation. It
verifies role provisioning, local service access rules, normal credential
retention and explicit pruning, the Node toolchain, read-only reference
checkouts and fresh worktree bases. It exercises nftables when permitted by
the container, including engine access by owner and gateway and refusal for
other officers. It checks rule generation otherwise. For the offline checks,
run `python3 -B subspace-installer/tests/policy_test.py`,
`python3 -B subspace-installer/tests/agentsview_test.py`,
`python3 -B subspace-installer/tests/headscale_test.py`,
`python3 -B subspace-installer/tests/private_network_test.py`,
`python3 -B subspace-installer/tests/sessions_test.py`,
`python3 -B subspace-installer/tests/usage_check_test.py`,
`python3 -B subspace-installer/tests/crew_mapping_test.py`,
`python3 -B subspace-installer/tests/fleet_job_test.py`,
`python3 -B subspace-installer/tests/fleet_job_push_test.py`,
`python3 -B subspace-installer/tests/fleet_checkout_test.py`,
`python3 -B subspace-installer/tests/fleet_restart_test.py`,
`python3 -B subspace-installer/tests/setup_test.py`,
`python3 -B subspace-installer/tests/pairing_setup_test.py`,
`python3 -B subspace-installer/tests/memory_test.py`,
`python3 -B subspace-installer/tests/medical_test.py`,
`python3 -B subspace-installer/tests/web_test.py`,
`python3 -B subspace-installer/tests/nett_session_test.py`,
`python3 -B subspace-installer/tests/nett_worker_test.py`,
`python3 -B subspace-installer/tests/nett_access_test.py` and
`python3 -B subspace-installer/tests/toolchains_test.py` (Python 3.11 or
later: detection reads TOML). The last builds small fixture repositories of
the kinds the toolchain detection must read, and checks the proposal,
including that a workflow step's `with: version:` belongs to that step's
`uses:`. `web_test.py` and `officer_code_gateway_test.py` also run the
rendered Caddy configuration against local fixtures when `caddy` is on
`PATH` or `CADDY` names it, preferably the pinned release.

The two real-Bun cases in `stargate_source_test.py` look for a native Linux
Bun matching the version in `lib/releases.tsv`: if `STARGATE_TEST_BUN` is
set, it must name the pinned executable or the tests fail. Otherwise they
search the fleet installation, then `PATH`. They reject shims and wrong
versions, use a fresh home and cache, and do not download dependencies.
If the pinned executable is missing, verify the release archive against
`lib/releases.tsv`, unpack it, and point the suite at the binary:

```sh
STARGATE_TEST_BUN=/absolute/path/to/bun python3 -B subspace-installer/tests/stargate_source_test.py -v
```

When none of the candidates qualifies, the tests report skips with the
required version and the paths they tried (use `-v` to see the reasons).

## Licence

The Subspace fleet installer is licensed under the
[Apache License 2.0](../LICENSE).

## Captain peer messages

Pass `--captain-peer-messages` to guided setup, or set `captainPeerMessages` to true in
`fleet.json`, with a Stargate revision containing [#364](https://github.com/aiconsultancy/stargate/pull/364).
The default is off. Each pinned OpenCode captain with crew can use `stargate_dm` to reach
another pinned crew-hosting captain by ID with `via: "ship"` or `via: "command"`.
Omit `via` for local crew mail. Agent dispatch has its own switch. Setup saves the choice
for upgrades. Use `--no-captain-peer-messages` to turn it off.

To exchange independent reviews across fleets on the same remote IRC server, register
a shared channel and grant the participating captains access. With standalone IRC
permissions and peer messages enabled, add this to each fleet's `fleet.json`, listing
the **other** fleet's authenticated captain accounts.

```json
"captainReviewPeers": {"channel": "#reviews", "accounts": ["example-wren", "example-jay"]}
```

Use the listed account as the target ID and `via: "ship"` for requests and replies.
The gateway tags the recipient in the shared channel. Everyone in the room can read
the request. Only invite trusted peers, as they can address captains in other joined
rooms too. Each fleet retains its own dispatch, repository permissions and review rules.

### Channel status

Guided setup enables channel status for new and existing hosted fleets
when signed officer access is on, every officer shares the OpenCode
gateway, and the pinned Stargate and hosted API support channel briefings.
Setup rechecks automatic publication on each run and keeps an existing interval
and fleet selection. Pass
`--no-channel-status` to opt out or `--channel-status` to enable it again.
For fleet configuration written by hand, set `api.enrolment` to `true` and
set `api.channelStatus` to `{"intervalMinutes": 240}` to enable publication,
or to `false` to keep it disabled on later setup runs. Use `enabled: false`
in the settings object to keep an interval and fleet override while disabled.
The installer checks the pin and supplies the existing officer sockets. Set
`api.channelStatus.fleet` to a registered slug or UUID to select the fleet
explicitly. With no override, channel status uses the configured dispatch
fleet. If neither is set, automatic publication uses the fleet verified by
the officer's signing socket. Setup preserves that choice as `fleet: null`
when you opt out or re-enable publication. A hand-written enabled block with
no fleet field uses the local slug in that case. Dispatch keeps using a
briefing's explicit fleet override when it has no override of its own,
including while publication is disabled.

The captain maintains the ship briefing. The rear admiral maintains
Starbase. Both read `subspace-request briefing` on ordinary work turns
and pipe the checked briefing to `subspace-request briefing --input -`
before asking for help, pausing, handing off or yielding. The gateway
invalidates a previous confirmation at turn start. A missed update
therefore stays unverified. Normal turns wait for a successful status check.
Use ordinary messages for fleets with separate Claude SDK gateways. Keep direct and promised replies and results
for untracked work in their original conversation too.

Lead with the situation. Summarise progress and blockers, then state
the next step. For dependencies on others, name the responsible role
and task. Omit issue keys outside your assigned work. Answer a ping
briefly in its thread. Still verify and reconfirm the briefing before yielding.

Include each human request as a structured action with a short instruction.
Keep personal requests out of shared prose. Link questions and approvals
to the exact issue in the officer's work or use `channel` for untracked
work. With a matching API the issue can also be assigned to the recipient
in a fleet project both can read. Include its key in `issueReferences`
for that personal action only. Keep it out of shared prose and pull
request bindings. If neither condition applies, verify ownership and
escalate to the responsible officer to register the request. Do not
substitute a parent or submit an invalid key. Until registered, leave
the turn unconfirmed. Submit empty text with `confirmed` false only
if you have a valid action or resolution. Otherwise skip submission.
Preserve outstanding requests. Link merge and review requests
to the pull request.

During each existing work turn, check every manual question and approval
the officer owns, including channel requests. Captains maintain their own
requests even when Starbase lists them. Resolve verified answers, withdrawals
and obsolete or superseded requests in the signed update and check the result.
For duplicates or superseded requests, first verify that one live request
covers the same recipient and outstanding obligation. Keep uncertain requests open.
Age, silence, a shared issue
or a closed ticket alone cannot settle a request or grant approval.
This check adds no timer, report or officer turn.

To correct a mislinked question or approval, verify the target and submit
the corrected action for the same recipient with a fresh UUID while
resolving the old ID in the same update. Decisions appear automatically.
Source events clear tracked requests. Manual requests need explicit
resolution. A failed delivery can leave a private pending draft
on the gateway. It retries transient failures without calling a model.
On conflict, reconcile the pending requests in the next normal turn
using the instructions generated for that officer.

Deploy the matching API and Channels reader first. Start with one fleet
and check that each ship shows its latest work, Starbase updates after
four hours of changes and an open decision appears once in Comms.
A quiet fleet needs no reporting turns. Keep the initiative morning
summary, explicit timers and urgent handovers on their own schedules.
After the pilot, an operator can set the interval to 1–1440 whole minutes.

If status delivery fails, keep urgent requests on their usual route and
post one short update for a material change in the original thread.
To roll back, remove the field, regenerate both the gateway configuration
and officer guidance and restart the gateway. Confirm that the reader
restores the transcript and its notifications when the ten-minute lease
expires. Keep the API available until the readers have switched back.
Previous briefings remain subject to retention and access checks.

### Crew hand-backs and timed check-ins

The installer enables Stargate completion wakes for pinned OpenCode captains
with crew. With agent dispatch enabled and an installed Stargate checkout
that supports IRC timers, it also configures the command channel, pinned
rear admiral and captain timer permissions. Older gateway pins keep their
existing fleet tools. A captain sets one earliest deadline in an IRC turn.
Setting another deadline or cancelling acknowledges the reminder. After ten
minutes without acknowledgement Stargate queues one rear admiral escalation.
No timer runs until a captain sets it.
