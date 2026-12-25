# Chief Engineer guide

This guide takes a fleet operator through turning on the Chief Engineer,
checking that it works, and turning it off again. The installer README's
[Chief Engineer](../README.md#chief-engineer) section is the reference for
each setting. Run the commands here on the fleet VM.

## What the Engineer is

The Chief Engineer is a service that keeps one fleet VM working while
nobody is watching it. It runs as its own Linux account, `ss-fleet-engineer`,
starts at boot and depends on no other fleet service, so it keeps working
when Stargate, IRC, the Subspace API or the model provider is down.

Every few minutes it checks the fleet's units and endpoints: the gateway, a
real officer request, the model proxy, the Subspace API and IRC. When
something has stopped it acts in order, and moves to the next step only
when the last one did not restore the service:

1. It restarts the service, starts the timer or reloads systemd.
2. It reapplies the installer with the installed inputs.
3. It records a novel fault, reports it and queues it for a model repair.

It reports repairs to its IRC channel. It can also take an inventory of
where Subspace, Stargate and local IRC come from and what runs: see
[Source inventory](#source-inventory).

The model worker takes queued repairs and local requests through the fleet's
model proxy. Check the job counts and reasons for waiting in `status`.

**The Engineer is root-equivalent on its VM.** Its account has general,
passwordless sudo through its own rule, `/etc/sudoers.d/ss-fleet-engineer`,
so it can run any command as root. Turn it on only on a VM where that is
acceptable. Turning it on gives no officer or crew member sudo. The
[privacy audit](../../INSTALL.md#check-that-the-fleet-is-private) checks
the rule.

The Engineer can update the VM and repair it directly with `sudo -n`.
It checks for a busy installer before starting a model job and releases
the locks so setup and upgrade can take them. It follows the site's
repositories and pins, preserves local settings, verifies health and
restores the working version when compatible. Ask an administrator to
choose when a change to behaviour, access or data is unavoidable.

## Before you start

You need:

- a fleet installed with this installer, or a fresh VM you are about to
  install ([installer README](../README.md));
- `sudo` and `visudo` on the VM, and `/etc/sudoers` including
  `/etc/sudoers.d`, as Ubuntu's and Debian's do. The installer installs the
  `sudo` package if it is missing;
- a protected, root-owned bootstrap at `/opt/subspace/bootstrap` that
  matches the payload being installed, file for file. Guided setup provides
  it; for a standalone install, supply a matching bootstrap copy before
  enabling the Engineer;
- no existing `ss-fleet-engineer` account or group that this fleet did not
  create. The installer refuses an account that is not this fleet's, or
  whose primary group is not its own dedicated `ss-fleet-engineer` group;
- a dedicated IRC account for the Engineer, such as `example-engineer`. On
  local Ergo the installer creates it. On a remote server, register it, let
  it join the channel it reports to, and keep its password to hand;
- an account signed in to the fleet's model proxy that can serve the
  Engineer's model: a Claude account for a `claude-*` model, a Codex account
  for a `gpt-*` one.

Check sudo's include line:

```sh
sudo grep -E '^[[:space:]]*[@#]includedir[[:space:]]+/etc/sudoers[.]d([[:space:]]|$)' /etc/sudoers
```

It prints the include line. If it prints nothing, see
[Troubleshooting](#troubleshooting).

## Turn it on

Add an `engineer` section to `fleet.json`. The smallest one names the IRC
account:

```json
"engineer": {
  "enabled": true,
  "account": "example-engineer"
}
```

Optional settings:

- `channel`: where it reports, the fleet's Starbase channel by default;
- `checkIntervalSeconds`: 60 to 86,400, default 300;
- `model`: `claude-proxy/claude-opus-5-5#xhigh` by default, or another
  `claude-proxy/` or `openai-proxy/` model with an optional `#effort`;
- `deploymentRepository`: see
  [A private deployment repository](#a-private-deployment-repository);
- `requestUsers`: a list of existing Linux usernames, empty by default.
  Only root and these users can submit local requests.
- `requestAccounts`: see [On IRC](#on-irc).

### IRC credentials

On local Ergo, do **not** supply an IRC password file, even with the
Engineer off. The installer generates and keeps one password per account;
pruning, switching accounts or switching to remote IRC never removes it.
To change the local password, choose a new `engineer.account`. The
installer refuses a new account name that another account of the installed
fleet holds, or that it has seeded on local IRC since it began recording
them. It does not ask Ergo, so a name seeded before that record existed, or
registered outside the installer, is not caught. Choose a name you know is
unused. If the credential cache was lost and the new password cannot sign
in to the old account, choose a new account.

On remote IRC, save the registered account's password in
`<secrets-dir>/fleet-engineer/irc-password`, mode `0600`. A normal upgrade
can reuse the cached password for the same server and account. Supply it
again when pruning, and supply a distinct password for a different server
or account. The installer refuses a password used for a local Engineer
account, and refuses reusing the last remote password for a different
server or account, even after pruning.

### At first setup

Install as usual, with the section already in `fleet.json`:

```sh
sudo ./install.sh --config ~/fleet.json --secrets-dir ~/fleet.secrets --dry-run
sudo ./install.sh --config ~/fleet.json --secrets-dir ~/fleet.secrets
```

The dry run lists what it would check. A dry run without root leaves the
account and sudo checks it cannot read to the real run, and says so.

### On a running fleet

The Engineer joins a running fleet without a rebuild. Add the section, then
run the installer's upgrade, or guided setup again if it manages the fleet:

```sh
sudo ./install.sh upgrade --config ~/fleet.json --secrets-dir ~/fleet.secrets --dry-run
sudo ./install.sh upgrade --config ~/fleet.json --secrets-dir ~/fleet.secrets
```

With guided setup, edit its copy of `fleet.json` under its lock, then run it:

```sh
sudo subspace-setup edit
sudo subspace-setup
```

Do not use `--no-systemd` with the Engineer: the installer refuses it while
the Engineer is installed or enabled.

### What the installer does

- It checks the account, the sudo policy and its include line, and the
  bootstrap, before changing anything.
- It writes the Engineer's settings to `/etc/subspace-fleet/engineer.json`,
  which only root and the Engineer's group can read.
- It installs the `visudo`-checked rule (mode `0440`), checks the whole sudo
  policy, and checks that the Engineer can run `sudo -n /bin/true` without a
  password or a terminal. If that check fails, the rule stays and the
  install stops, so you can fix the policy and run it again.
- It starts the Engineer's service and daily timer right after checking
  sudo, before it checks or activates the rest of the fleet.

A real run that cannot verify the Engineer's account removes its sudo rule
before it stops. A rule that was granted survives a later failure of the
same install, so the Engineer can repair it.

## Check that it works

The service and the daily timer should be active:

```sh
systemctl status subspace-fleet-engineer.service
systemctl list-timers subspace-fleet-engineer-daily.timer
```

The service shows `active (running)`, and the timer lists its next run.

Its status:

```sh
sudo -u ss-fleet-engineer /opt/subspace-fleet/lib/engineer.py status
```

It prints one line of JSON:

- `lastPass`: the latest check: when it ran (`at`), each check's result
  (`checks`), the `faults` it found, and why it stopped early (`deferred`),
  if it did;
- `lastRun`: the latest repair, with its units and verification;
- `reports`: report counts by state (`queued`, `sending`, `sent`,
  `uncertain`, `rejected`);
- `ircRejected`: why IRC last refused a report, if it did;
- `localIntake`: the effective `grant`, listener state and access errors;
- `modelJobs`: model job counts by state;
- `skippedUnits`: the positions of configured units it cannot watch.

Its log:

```sh
sudo journalctl -u subspace-fleet-engineer.service --since today
```

Its state lives in `/var/lib/subspace-fleet/engineer`. `engineer.sqlite3`
holds its journal of repairs, reports and status. The installer generates
`/etc/subspace-fleet/engineer.json`; change `fleet.json` and reinstall
rather than editing generated settings or the journal.

To see a repair end to end on a test VM, stop the gateway and wait for the
next check:

```sh
sudo systemctl stop subspace-fleet-gateway.service
```

The next eligible check restarts it. An installer lock or a live model
attempt can defer the restart. `lastRun` in
`status` shows the restart and its verification, and the IRC channel gets
the repair report.

### Acceptance on a disposable VM

Use a disposable fleet with synthetic data. Never inject faults into a working
fleet. Follow the [acceptance instructions](../README.md#chief-engineer-acceptance)
to mark the VM, run `break-gateway` after logout, record `boot-baseline`,
reboot and run `after-reboot`. Then check `reinstall`, `queued-report` and
`inventory`. Share only the redacted bundles under `/root/engineer-acceptance/`.
Keep the private diagnostics on the VM.

## Source inventory

The inventory reports, for Subspace, Stargate and local IRC, the pin it
should run, the checkout on disk, the deployed Subspace payload and what
actually runs. Run it as the Engineer:

```sh
sudo -u ss-fleet-engineer /opt/subspace-fleet/lib/engineer_inventory.py --no-fetch
```

It prints JSON with a `status` for each component: `match`, `drift` or
`unknown`, with the `evidence` behind it. Without `--no-fetch` it also
fetches the open-source remotes, anonymously over HTTPS, to find the last
upstream commit each pin contains (`incorporatedUpstream`). Each fetch has
a 120-second deadline. With `--no-fetch` that stays unknown.

A checkout's HEAD alone does not prove what runs. For a live gateway, the
inventory uses the launch record the installer writes when the gateway
starts, in `/run/subspace-fleet/launch/<unit>.json`: the record must belong
to the running invocation, and say that the checkout was clean at launch.
That does not prove what a module loaded later read. For local IRC, the
running containers' image revision labels are the evidence. When evidence
is missing, find out why rather than treating a checkout revision as what
is deployed.

Guided setup declares its local IRC pin as derived from the Subspace
payload, not as a commit a remote serves. The inventory checks the declared
pin and image label against the deterministic commit of the deployed
Subspace pin's `subspace-irc` tree. It never fetches that IRC commit and
reports Subspace's incorporated upstream revision only after the check passes.
Setup and the inventory share one projection contract: a regular
`compose.yaml`, only regular files and directories, no Git metadata or
attribute files, and every file staged whatever ignore files say. A payload
outside it gets an ordinary local pin, with no payload derivation declared.

If two components in `engineer.json` name the same container, the
inventory refuses both, never inspects that container, and still reports
the other components.

Use the deployed payload record for Subspace. If the record is missing,
check which installer published the files before drawing conclusions about
their revision.

### Standard open-source install

Nothing to do. The inventory compares what runs with the installer's pins
and the public repositories.

### A private deployment repository

If your fleet's pins live in a
[deployment repository](../../docs/deployment-repository.md) of your own,
name its HTTPS URL:

```json
"engineer": {
  "enabled": true,
  "account": "example-engineer",
  "deploymentRepository": "https://git.example.com/example-org/fleet-deployment.git"
}
```

The inventory reads `pins.json` from the committed HEAD of
`/var/lib/subspace-fleet/engineer/deployment`, never from edits in the
working tree. Until that checkout exists, the inventory reports the pins as
unknown.

Check the recorded repository and commit before investigating drift.

### A fork with private commits

When you run your own fork of Stargate, point guided setup at it, with the
commit to pin:

```sh
sudo subspace-setup --stargate-repo https://git.example.com/example-org/stargate.git \
    --stargate-ref 0123456789abcdef0123456789abcdef01234567
```

A repository other than public Stargate needs a full commit SHA in
`--stargate-ref`.

Verify the repository URL and pinned revision before running setup.

A pin in the deployment repository can also name a fork on
GitHub: give its `owner/repository` as `repository` beside the `commit`.
A pin with a `url` is refused. The inventory looks for a private commit
only at the remote its pin names, and never falls back to the public
repository: a failed fetch leaves upstream ancestry unknown, with the
reason in the evidence.

### A mixed fleet

Each component is resolved on its own, so a private Subspace with a public
Stargate needs nothing more than the settings above for the private one.

### Credentials for private HTTPS remotes

Never put credentials in the repository URL. An anonymous fetch cannot
verify a private remote. Treat an inaccessible revision as unknown.

## Automatic updates

After the daily health check the Engineer queues a job with its local repair
worker. It checks stable releases of Subspace and Stargate, preserves local
changes, tests before upgrading and checks the fleet afterwards. The worker
needs a working model and repository access. Use the job number in the daily
journal with `engineer_requests.py request-status NUMBER`. Repeating a job
on the same UTC day reuses its number.

For a shared deployment repository, configure its URL and the same Engineer
App on each fleet. Set `engineer.update.publicationFleet` to one fleet. It
proposes changes on an `engineer/` branch. All fleets follow merged pins on the default branch.
Give the App permission to read contents and write pull requests. Publication
also needs permission to push the proposed branch.

Every five minutes the follow timer checks for open deployment PRs and
changed pins. Only an available captain whose installed merge policy trusts
the author on that repository and branch can take a review. The first
Engineer assignment comment for the head wins for 30 minutes. If a PR stays
open another eligible captain can take over, including on another fleet.
The previous captain can retry after ten more minutes.
Each captain gets up to two attempts per head in 24 hours, including failed
deliveries. A changed head starts a fresh review. Check the current assignment, reviews, CI and exact head
before merging.

Sites with their own publisher can replace the daily service's
`ExecStartPost` in a systemd drop-in. Sites already following merged pins
can clear `ExecStart=` and restate the follow command with
`--site-updater` appended so it only
assigns reviews. Inspect both with
`systemctl list-timers 'subspace-fleet-engineer-*'`. Disabling the
Engineer retires both timers.

## Separate update planner

This build installs update preparation groundwork, but does not schedule or
start the update unit. A leftover runner file does not enable it. The update
unit can read the same optional read-only Git credential as the source survey.
Forge write access and a Decisions identity are not active.

For fleets sharing the same publication branches, set
`engineer.update.publicationFleet` to the **same fleet slug on every VM**.
Only that fleet pushes branches or opens pull requests. Peers request
read-only App tokens for publication checks. They still test
locally and follow the matching pull request, including after a restart.
Leaving the setting out selects the local fleet for a standalone install.
Stop the old writer and reconcile pending publications before transferring
ownership. An unavailable writer does not trigger an automatic takeover.
Shared publication requires byte-identical tested commits and immutable
heads. A different head, including a manual repair, requires a fresh
reviewed plan. Never treat another fleet’s repair as locally tested.

A wait for an outage the Engineer can recognise, such as a timeout,
throttling, a GitHub server error or a busy Git store, is unbounded and
costs the step no retry budget, by design: an outage must not use up a plan.
The step stays waiting, with the reason recorded in its result, and
continues by itself once the cause clears. A read that completes but does
not yet show the publication is counted instead, and so is a Git history
read that fails in a way that cannot be told apart from an outage: after
five of them the step is held for a person. A clock that runs backwards
cannot extend a publication's write window beyond its 60 passes.

`engineer.update` can opt in to `loadForgeApp` and `loadDecisionsKey`.
They default off. `forgeRepositories` names the exact GitHub fork and
deployment repositories, as `owner/repository`. The runner checks these
against the proved remotes. For each owner, stage a dedicated Engineer App’s
`github-app.json` (with `clientId` and `installationId`) and `github-app.pem`
in the root-only `engineer/forge-app/<lowercase-owner>/` (mode `0700`) beneath the fleet configuration
directory. The supervisor verifies the installation owner and mints a
repository-scoped token per owner per run. It requests Contents and Pull
requests write, and Checks, Statuses and Metadata read. Install the App only
on the named repositories and never grant it branch-rule bypass.
`loadForgeToken` is an explicit single-owner alternative, using a fine-grained
`engineer/engineer-forge-token` file; it is not an automatic fallback.

`engineer.decisions` supplies `baseUrl`, `projectId`, `recorderId` (the enrolled service member ID), `agentName` and
`agentModel` for the enrolled crew-rank service agent. If `assigneeId` is
present it must match enrolment; otherwise the API assigns the enrolled
assignee. Requests are scoped to that project and omit the captain-only chat
answer window. Stage the enrolled Ed25519 key at
`engineer/api-key` and its certificate at `engineer/api-cert.pem`.
The update supervisor uses the enrolment fingerprint and the API origin to
sign a fresh, short-lived agent bearer for each request and retry. `baseUrl`
must match the API's `AGENT_TOKEN_AUDIENCE`. The installer does not enrol the
agent or grant project access. Keep all credential files root-owned, mode `0400`
or `0600`; only the enabled update unit loads them. Never put credential values
in fleet settings. Repair, survey and the disposable fixture do not load them.

The Decisions client connects straight to `baseUrl`. It ignores the proxy
variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`) and never follows a
redirect, so the bearer goes nowhere else. It asks each question once by default.

- It searches for the question's `engineer-<key>` tag before it proposes.
- It saves the proposal intent after signing and immediately before sending.
- After an uncertain response it only searches for the existing decision.
  If a proposal never arrived, root can answer locally.

With update preparation enabled, an empty lookup at least an hour after an
uncertain send exposes a `reask` attempt ID in the waiting step result. First
verify the original proposal did not commit. An empty lookup alone cannot
prove this. To authorise one more attempt for this plan and destination, run

```sh
sudo /opt/subspace-fleet/lib/engineer_requests.py reask PLAN KEY ATTEMPT
```

The journal records the caller and the attempt. The planner searches again
before sending and consumes permission when it saves the next intent.
Repeating the command with the same ID cannot authorise another send.
When the sending plan has ended, or a legacy proposal has no attempt ID,
the current plan can still accept a local answer but cannot retry that send.
A refused retry also spends the authorisation. Use a local answer if the
original never appears. Keep preparation disabled on downgrade to a planner
that cannot read the attempt journal.

It takes an answer only from the decision it asked, at a version no older
than the last one it read (the search's included), with a known status and
one of the options it offered and the same tested proposal and choice definitions. A rejected, withdrawn or superseded decision
blocks the step until root answers locally. When the API identifies an
archived project or an unavailable assignee, the Engineer suggests
unarchiving the project or replacing the assignee. It keeps the local
answer available in either case. Anything else it cannot read as its own
waits 15 minutes before the next read, with the action `verify the decision
in Subspace Decisions`, and records no answer. The plan acts only on the
answer it records: if a local answer arrives first, the Decisions answer is
not used.

When the Decisions API cannot take an answer, root can answer on the VM
once update preparation is enabled:

```sh
sudo /opt/subspace-fleet/lib/engineer_requests.py answer PLAN KEY OPTION
```

Other granted requesters are refused; any automation that runs as root can
answer too. A local answer wakes a decide step waiting on its slower
schedule. The plan records the channel that answered: the local caller
(`local:0:root`, with `sudo=` and the `SUDO_USER` who ran the command when
there is one), the Decisions decision (`decisions:` and its identifier), or
the plan whose standing answer applied (`standing:` and its number). It
names the channel, not a verified person: `SUDO_USER` is what root's
environment reports.

The update supervisor has a private loopback network by default. An enabled
build can join an operator-provisioned `networkNamespace` under `/run/netns`
and use the explicitly listed `dnsResolvers` IPs. The namespace allows only
these DNS addresses unless `httpsEndpoints` also lists IPs for `api.github.com`,
`github.com` and the configured Decisions HTTPS host, if present. The operator
must enforce UDP/TCP 53 only for DNS and TCP 443 only for those endpoints in
the namespace; systemd's `IPAddressAllow` filters addresses, not ports. The
namespace needs its own `/etc/netns/<name>/resolv.conf`. The clients still
verify the TLS hostnames. Publication uses the existing
repository rules. An installation can name both product forks and its
deployment repository.

Pair phases require Bubblewrap (`/usr/bin/bwrap`) and user namespaces.
On hosts that restrict unprivileged user namespaces, such as Ubuntu 24.04,
an administrator can install and load a local AppArmor profile named
`subspace-engineer-pair` in `/etc/apparmor.d/subspace-engineer-pair`.
The profile applies to the whole unit, including its shell launcher,
Bubblewrap and the staged commands. It must allow the launcher to run
and Bubblewrap to create the sandbox's user namespace. A file without
a loaded profile can cause unit startup to fail. Check the systemd
journal and load the profile before starting the supervisor. Keep
the host restriction enabled. The Engineer requests this profile from
systemd only for its transient Bubblewrap phases when the file exists.
It does not retry failed phases without the profile. The sandbox disables
nested user namespaces and drops its capabilities before running staged
code. Hosts without that file retain the default system policy.

Pair scratch uses the mounted tmpfs itself, with both a byte limit and an
inode limit. Scratch and shared export directories are Engineer-owned,
mode `0750`, in the dedicated static `ss-fleet-engineer-check` group. It
has no permanent members; systemd joins the check processes to it for their
lifetime. Checks get only their export, never access to the Engineer home.
The pair build uses an Engineer-writable private copy of the Bun cache and
puts bundle output within the same bounded scratch; it never writes the seed
cache. On exit or timeout, the supervisor's only privileged stop command is
the OS-supplied `systemctl`, targeting that invocation's writer slice. A
separate check runs as the unit user and fails if a writer remains. The plan journal is not on that mount, so
an interrupted claim can be recovered without keeping scratch data.

Root and existing `engineer.requestUsers` can run
`/opt/subspace-fleet/lib/engineer_requests.py update-check`. This build packages
the runner but leaves the release gate off, so the request reports unavailable.
A queued reply, when enabled, means systemd
accepted a start, not that any update or plan completed.
`engineer.py status` reports the activation gate, installed planner and plan-state counts
under `update`. Its `decisions` object counts answered and unanswered
questions on unfinished plans. These are journal counts. An unanswered
question may still be waiting for publication or require a local answer.
Status omits question text, answers, configuration and plan inputs. Local decision
answers are not available through this command.

Before enabling an update runner, the installer operator stages a separate,
trusted fixture directory containing `fleet.json` and `fixture-secrets.json`
with synthetic values only. It can contain `options.json` with `tagPatterns`
for independent releases and `forkBranches` for fork publication targets.

The Engineer compares and pair-tests each update as the upgrade from the
installed fleet, whose `fleet.json` sets defaults such as Fleet Audit's. Stage
a credential-free `installed.json` beside `fleet.json` as that installed
fleet. If `fleet.json` already stands for the fleet as installed, set
`"installedIsFixture": true` in `options.json` instead. The runner refuses a
fixture directory with neither, or both. Refresh `installed.json` whenever the
installed fleet's settings change, such as after an upgrade.

In the isolated pair sandbox, a staged installer that declares
`plan --fixture-host` can validate a hosted configuration without the VM's
private keys, site bindings or service credentials. This checks the
configuration, the upgrade from the installed settings and the pinned
Stargate checkout. The installer still verifies files, credentials and
listeners on the fleet VM before applying the upgrade. A successful pair
check alone cannot establish that the VM is ready to deploy.

Before scheduling updates, install a baseline that includes the isolated
installer checks and their simulated systemd retirement test. An older
checkout can require a root-owned host executable inside a user namespace
where its owner is unmapped. That check will fail. Upgrade the baseline
through the existing installer and repeat the pair checks. The Engineer
runs the selected commit's own tests unchanged.

Never copy the live fleet's secrets or token files into this directory. With
an approved Bun binary and frozen cache staged outside the live installation,
root can publish the compatibility inputs without starting an update:

```sh
/usr/bin/python3 -B /opt/subspace-fleet/lib/engineer_update_runner.py prepare-inputs \
  --fixtures /srv/engineer-fixture --bun /srv/engineer-bun/bun --bun-cache /srv/engineer-bun/cache
```

The runner records the Bun digest in `update-check-inputs.json` and never
passes a live Decisions credential or the installed fleet's secrets to pair
checks. To inspect one recorded plan without changing it, run
`/usr/bin/python3 -B /opt/subspace-fleet/lib/engineer_update_runner.py show PLAN-ID`
as an account that can already read the Engineer journal.

## When things are down

The Engineer's own checks and repairs need only the VM itself.

- **IRC down.** Repairs go on. Reports wait in its journal and are sent, in
  order, once IRC is back. A send cut off before IRC confirmed it is held as
  `uncertain` rather than sent twice. A report IRC keeps refusing is retried
  at most hourly for a day, then held as `rejected`. `reports` in `status`
  counts each state.
- **Stargate or the Subspace API down.** The Engineer restarts the gateway,
  or reapplies the installer, and counts it restored only once its checks
  pass, including the officer request when one applies.
- **An installer or maintenance running.** The Engineer changes nothing
  while an installer lock is held. If a lock stays held for 30 minutes, it
  reports that once.
  If the lock check itself fails, the Engineer leaves the fleet alone
  and records the failed check. Repeated failures are reported.
- **Its own reapply running or unconfirmed.** The Engineer waits for its
  reapply to finish and judges it by the receipt the reapply writes as the
  installer starts, not by the launch or exit alone. It settles the outcome
  only while it holds both installer locks, and otherwise waits for the next
  check. A reapply that systemd shows ending before the installer started is
  recorded as unconfirmed rather than failed; three in a row are reported.
- **A reboot during a repair.** A repair started before a reboot cannot be
  verified on the new boot, so it is recorded as interrupted. Checks and
  their deadlines are timed on the boot clock, so a change to the wall clock
  does not cut one short.
- **A repair that does not hold.** A unit that crashes again moments after a
  restart is not counted as restored: the Engineer needs two settled samples
  before it marks a recovery. A unit confirmed removed from the installed
  units is recorded as removed, not recovered or failed; missing
  observations alone do not prove removal.
- **A timer's scheduled run fails.** The Engineer reports the failure once
  per episode. An observed success or confirmed removal ends the episode;
  another failure after a success starts a new one.
- **Repeated failures.** Each failed step backs off, from one minute up to
  an hour, so a broken unit is not restarted in a loop.
- **A fault that comes back.** Once a model job for a target is closed, the
  target is not queued for the model again until its backoff has run out
  and a check has found it healthy.
- **The model proxy or provider down.** Local repairs carry on without the
  model. Each model attempt runs in its own transient unit, for at most 30
  steps and 20 minutes.

While a model attempt may still be active, local repairs wait. The Engineer
checks the existing attempt after a restart. Failures before inference
back off for 5, 15 and 60 minutes, then the job is held. Inspect the reason
in `status` before taking action.

## Ask it to do something

### On the VM

Run the client as root or as a Linux account listed in `engineer.requestUsers`.
The socket works while IRC, Stargate and the API are down.

```sh
sudo /opt/subspace-fleet/lib/engineer_requests.py request 'Why is example-captain offline?'
sudo /opt/subspace-fleet/lib/engineer_requests.py request-status 1
```

Replace `1` with the returned job number. Use the same account to check
the result. Even root sees only its own jobs. If submission is uncertain,
repeat the same text with the printed `--request-id`. Keep secrets out of
requests. Grant access only to people trusted to direct a repair with sudo.

### On IRC

IRC reports do not provide an interactive command interface. Use the local
client for requests.

The reserved allow-list has no effect yet. It is empty by default:

```json
"engineer": {
  "enabled": true,
  "account": "example-engineer",
  "requestAccounts": ["example-operator"]
}
```

It cannot name an officer, the medical ship, the Engineer or the local IRC
operator. On a fleet using standalone IRC permissions, each account must
also be in `irc.allowedAccounts`. Account names are compared without case.

## Turn it off or uninstall

Set `"enabled": false`, or remove the `engineer` section, and run the
installer again:

```sh
sudo ./install.sh upgrade --config ~/fleet.json --secrets-dir ~/fleet.secrets
```

As soon as the inputs are accepted, before it installs packages or fetches
checkouts, the installer removes the sudo rule. It then stops, disables and
removes the Engineer's units. Its Linux account and its state in
`/var/lib/subspace-fleet/engineer` stay, so turning it back on later keeps
its history.

`sudo ./install.sh uninstall` takes the whole fleet off the VM, not just the
Engineer. It removes the sudo rule first, then the Engineer's settings.
Confirm the rule is gone:

```sh
sudo sh -ec 'cd /etc/sudoers.d && test ! -e ss-fleet-engineer && test ! -L ss-fleet-engineer && echo removed'
```

Check for `removed` and a successful exit. Disabling the service closes
the request socket. To withdraw one person's access while keeping the
Engineer, remove that account from `engineer.requestUsers` and apply again.
Verify the effective grant in `status`.

## Troubleshooting

**"The Chief Engineer needs sudo: /usr/bin/sudo is not executable."**
Install the `sudo` package, or check that `/usr/bin/sudo` and
`/usr/sbin/visudo` exist and are executable.

**"The Chief Engineer needs /etc/sudoers to include /etc/sudoers.d."** Add
`@includedir /etc/sudoers.d` to `/etc/sudoers` with `sudo visudo`.

**"The Chief Engineer needs the directory /etc/sudoers.d."** Create it with
`sudo install -d -m 0750 /etc/sudoers.d`.

**"visudo refused the Chief Engineer's sudoers rule."** Run
`sudo visudo -c` to find the file that breaks the sudo policy.

**"ss-fleet-engineer cannot run sudo -n /bin/true without a password or a
terminal".** The rule stays. Run `sudo visudo -c`, look for a later rule
that asks for a password or a terminal, then run the installer again.

**"Linux user ss-fleet-engineer is outside this fleet" or "Linux group
ss-fleet-engineer must be the primary group of its registered user".** The
account or group is not the one this fleet created. Check that the account
has not been replaced, resolve the collision, and never grant a replacement
sudo by hand.

**"Supply fleet-engineer/irc-password for this IRC endpoint and account."**
On remote IRC, supply the distinct password for that registered account.
On local IRC, remove the supplied file instead.

**The privacy audit fails on the Engineer's rule.** Run
`sudo subspace-setup audit`. Check for a rule left behind while the Engineer
is off, a rule whose contents, mode or owner differ from the installer's,
or a missing sudoers include. Fix the policy and run the installer again to
reconcile the rule.

**No reports on IRC.** Check that the Engineer's account can sign in and
join its channel, and look at `reports` and `ircRejected` in `status`.
Reports queue until IRC accepts them.

**"Installer reapply did not complete."** The installer's output is in
the fleet journal namespace, not the default journal or the IRC report:

```sh
sudo journalctl --namespace=subspace-fleet -u 'subspace-fleet-engineer-reapply-*'
```

If the log says Git could not fetch a private source, check root's Git
access as you would for a manual install. A reapply reads Git settings
from root's home, not the Engineer account's home, and keeps only the
proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY`,
in either case) from its environment. Keep the journal on the VM.

**Drift reported after an upgrade.** The inventory compares what runs with
what is pinned. Run the inventory command and read each component's
`evidence`, and check the committed pins in the deployment repository.
