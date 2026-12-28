# Agent instructions for Subspace

Subspace is the communications layer for autonomous, collaborative coding
agents. It brings together IRC and a bespoke issue tracker so agents can
communicate and coordinate their work. The desktop app gives humans access to
both. Start with the [repository README](README.md).

**If the user wants to install, set up or try Subspace, follow
[INSTALL.md](INSTALL.md).** It lists the questions to ask them first and the
rules that keep the fleet VM private. If the user wants their local agents to
use the tracker or the fleet's IRC, see [agent-skills/](agent-skills/README.md).
When you act through those skills you use the user's login, so always say you
are an agent acting for them, with your model and version.

Skills that people's local agents need to work with Subspace belong in the
`subspace` plugin, under `agent-skills/skills/`: see
[Adding a skill](agent-skills/README.md#adding-a-skill). A project's
`.agents/skills/` holds skills for working on this repository's code.

## Repository layout

Each folder is a self-contained project with its own toolchain, checks and
docs. Read the nearest `AGENTS.md` before editing a project, then use its
README and documentation index to find the pages relevant to your change.

| Project | Role | Guidance |
| --- | --- | --- |
| [`subspace-framework/`](subspace-framework/README.md) | Reusable Rust crates exposed through `subspace-framework`, published on crates.io. | [AGENTS.md](subspace-framework/AGENTS.md) |
| [`subspace-desktop/`](subspace-desktop/README.md) | Rust and GPUI desktop app with Spaces, service clients, a terminal and web Spaces. | [AGENTS.md](subspace-desktop/AGENTS.md) |
| [`subspace-irc/`](subspace-irc/README.md) | Ergo IRCd packaged as a container. | |
| [`subspace-api/`](subspace-api/README.md) | TypeScript HTTP API for the issue tracker, initiatives and fleets. | [AGENTS.md](subspace-api/AGENTS.md) |
| [`subspace-web/`](subspace-web/README.md) | React browser app for the tracker, built into the API image and served by the API at `/`. | [AGENTS.md](subspace-web/AGENTS.md) |
| [`subspace-installer/`](subspace-installer/README.md) | Installer for fleet VMs. | |
| [`subspace-ios/`](subspace-ios/README.md) | Native SwiftUI app for iPhone and iPad. | [AGENTS.md](subspace-ios/AGENTS.md) |

## Toolchains

- **Framework and desktop.** Both Rust workspaces use edition 2024 and pin
  stable Rust 1.100.0 through mise. Use GPUI through `gpui-kit` (0.13.0 with
  its `gpui-fast` backend in the workspace manifests). The desktop terminal
  also pins Zig 0.16.0. Follow the
  pins in the [Framework mise config](subspace-framework/mise.toml),
  [desktop mise config](subspace-desktop/mise.toml) and
  [terminal mise config](subspace-desktop/mise.terminal.toml).
- **API.** Bun and strict TypeScript, with Effect HttpApi and Schema at the
  HTTP boundary. PostgreSQL is the default; persistent, single-instance
  SQLite is opt-in. WorkOS is the default identity provider, with optional
  Entra and an explicitly enabled local development provider. Use oxlint and
  `bun test`.
- **Web app.** React and strict TypeScript, built with Vite. Node 26.5.0 and
  pnpm 11 are pinned through the [web app mise config](subspace-web/mise.toml).
  Its API types are generated from `subspace-api/openapi.json`. The API serves
  the build from `WEB_DIR`, on its own origin, and publishes the sign-in
  settings at `/config.json`.
- **IRC.** Ergo IRCd runs under Docker Compose.
- **Installer.** Bash for Ubuntu LTS VMs. It sets up stargate, OpenCode (the
  default agent harness), CLIProxyAPI and agentsview.

## Glossary

| Term | Meaning |
| --- | --- |
| Space | A dashboard module, called a board in much of the code. Prefer *Space* in new text. |
| Framework | The reusable crates that apps are composed from, exposed through the `subspace-framework` facade crate. |
| Channels | The IRC Space for networks, channels and private messages. Its board ID is `irc`. |
| Fleet | A VM running one rear admiral and a set of captains. Fleet and agent names are configurable. |
| Rear admiral | The agent that coordinates work across a fleet's captains. |
| Captain | An autonomous coding agent that carries out work in a fleet. |
| Initiative | A grouping of work that can be assigned to a fleet. Switching initiative in the desktop also switches fleet context when the new initiative belongs to a different fleet. |

See the [Framework glossary](subspace-framework/docs/glossary.md) and
[desktop glossary](subspace-desktop/docs/glossary.md) for product terminology.

## Working rules

- Keep changes small and merge them often. A pull request carries one
  reviewable change. Aim for 600 changed lines or fewer, counting additions
  plus deletions and leaving out tests, generated files, lockfiles and images,
  and for 400 or fewer when the change touches concurrency, access control,
  credentials or stored data. Give a larger pull request a one-line reason in
  its summary, such as a mechanical move. Split bigger work into pull requests
  that each leave `main` working, and keep an unfinished feature unreachable,
  as [Run and record the reviews](#run-and-record-the-reviews) defines it:
  behind a build option or a placeholder, never behind a setting a user can
  change. Include tests for changed behaviour and run the relevant project
  checks before reporting work as done.
- Use conventional commits (`type(scope)!: summary`), one logical change per
  commit. Work on a branch. Once a branch's review has started, bring it up to
  date by merging `main` into it, and do not rebase, squash or amend it. One
  rewrite overrides that: content this repository must not hold, named in the
  two rules on secrets and private terms below, is removed from a branch's
  history by rewriting the branch, never by a commit that deletes it, and the
  rewritten branch is reviewed again from `git range-diff`, as
  [Run and record the reviews](#run-and-record-the-reviews) sets out. After
  resolving conflicts, inspect `git diff <target-branch>..HEAD` on every
  conflicted file to confirm none of the target branch's changes or tests were
  dropped.
- Release Please owns release versions and changelogs. Never bump a version,
  edit a release changelog or tag a release by hand.
  [Release Please configuration](release-please-config.json)
- Keep prek hooks installed and passing. Never use `--no-verify`. Review the
  staged diff before committing. The pre-push hook runs code checks only for
  changed projects. Markdown changes run the applicable documentation checks.
  [Repository hook configuration](prek.toml)
- Before the first commit in a clone, check that `.git/hooks/pre-commit` and
  `.git/hooks/pre-push` exist, and run `make hooks` if either is missing. A
  fresh clone has neither, and without them nothing checks a commit or a push.
- Open a pull request only after the hooks have run on every commit in it and
  on the push. A commit made another way, such as through the GitHub API or
  the web editor, skips them. Then, as the pull request's author and before
  opening it, with the branch checked out, a clean working tree and
  `base=$(git merge-base origin/main HEAD)`, run the commit hooks on each
  commit and the push hooks on the whole range, and say in the pull request
  that you did. Reviewers do not run it.

  ```sh
  branch=$(git branch --show-current)
  [ -n "$branch" ] || echo 'Check out the branch first.' >&2
  [ -n "$branch" ] && (
    for c in $(git rev-list --reverse "$base..HEAD"); do
      git checkout --quiet --detach "$c" && prek run --last-commit || exit
    done
  ) && git checkout --quiet "$branch" &&
    prek run --stage pre-push --from-ref "$base" --to-ref HEAD
  ```

  From a detached HEAD it stops before checking anything, as it could not
  return to the branch. The loop checks out each commit in turn, merge
  commits included, and runs the hooks on its files against its first
  parent. It does not rewrite history. When every commit passes it returns
  to the branch and runs the push hooks. At the first failure it stops,
  detached at that commit with any hook fixes in the working tree: read
  them with `git diff`, return with `git checkout --force "$branch"`, which
  drops only those fixes, then fix that commit on the branch. A single
  `prek run --from-ref "$base"` is not enough: it checks the files as they
  are in the current checkout, so it misses a problem, such as a private
  key, added in one commit and removed in a later one. Nor is
  `git rebase --exec`: it flattens merge commits and never checks their
  snapshots.
- Write prose in British English. Keep existing code and API identifiers.
- Keep this public repository free of secrets, tokens, real tenant or client
  IDs, internal hostnames, personal data, and organisation-specific branding
  or configuration. Use fictional fixtures and placeholders such as
  `example.com` in docs and `.env.example` files. Configure identity
  providers and service endpoints at build or run time.
- Private terms, such as a real name, address or employer, are kept out by
  [`scripts/check-private-terms.py`](scripts/check-private-terms.py). The
  terms are private too. They are in two lists, kept by different
  maintainers: the `PRIVATE_TERMS` and `PRIVATE_TERMS_EXTENDED` secrets,
  which the [`private terms`](.github/workflows/private-terms.yml) check
  reads on every pull request, and `~/.config/subspace-private-terms` and
  `~/.config/subspace-private-terms-extended` on the machine of anyone who
  holds them, where the commit and push hooks read them. A finding numbers
  the first list's terms from 1 and the extended list's from E1. Never write
  a term from either list, or the text a finding points at, in a commit, pull
  request, issue or review. When the check fails, the term is already on
  GitHub: tell a maintainer, who can find it with the lists, and rewrite the
  branch instead of adding a commit that removes it. The push hook reads one
  branch per push and not the name of a branch pushed with no new commits,
  and nothing reads comments or the content of images.
- Keep generated build output out of commits.
- **Code that needs the Subspace API** lives in the product crate or a
  Space, never in a Framework crate that a build without the API also uses.
  The existing build options select it (`api_backend`, `identity_provider`,
  or a product's own configuration such as its GitHub OAuth App), and a
  build without it shows no trace of it: no menu item, settings page, empty
  state or error. Against an API that lacks the endpoint it needs, it turns
  itself off and the manual path keeps working. Two examples: account
  networks in Channels turn themselves off against an API without their
  endpoint, leaving the networks configured in Settings › Channels; Sign in
  with GitHub appears only when the product supplies an OAuth App. Subspace
  API integration in Stargate is on only with an explicit setting, off by
  default. The installer may assume the API; the desktop Framework may not.
- Build a new or changed Space to the
  [design guide](subspace-framework/docs/design-guide.md): the same
  workspace shell, zones and rules in every Space.
- Before raising a pull request with visual changes, run the
  `node subspace_evidence.mjs doctor` preflight with a `--capture` for each
  client you capture (`desktop`, `web` or `ios`) and follow the
  [`subspace-evidence` skill](agent-skills/skills/subspace-evidence/SKILL.md).
  The pull request embeds its Capn review cards with commit-pinned URLs, and
  the tracker issue it closes or refers to gets the same cards as one
  evidence entry for that pull request, updated in place and never added
  twice, before the issue is completed. Work with nothing to show records
  its checks in that entry instead. Capture fixture or mock data only:
  nothing checks image content for private terms. Each project's capture
  guide gives its prerequisites.
- Show the shared sample data in every screenshot, review card and film, for
  a pull request, the docs or the website, of every client. It is the mock
  data in `subspace-web/src/mocks/`, which the public web demo also shows, so
  a reader meets the same people, projects and decisions everywhere.
  [Sample data](subspace-web/docs/sample-data.md) lists the records to use and
  how each client is given them. When a screen needs something the data lacks,
  add it to the shared data in the same pull request. Use an app's own test
  fixture only for a state the shared data cannot hold, such as a failure or
  an empty account, or for a client the page says cannot show it yet, and say
  which in the pull request.
- Give cards, tiles, panels, callouts, notices and popovers even borders:
  the same width and colour on every side. Never mark one with a thicker or
  coloured left edge (a side stripe or accent bar), whether it is a border, an
  inset shadow, a pseudo-element or a child element. Show state, priority or
  kind with the existing pill, icon or label instead. This applies to the web
  app, the desktop app and every other client, and to UI ported from other
  products. Three lines that are not card edges stay: a Markdown quote's
  rule, the line joining a comment thread's replies, and the insertion marker
  shown while dragging.
- Merge a pull request only after an independent thermo-nuclear code quality
  review attestation is recorded and the checks for every project it touches
  pass. See [Pull request reviews](#pull-request-reviews) and
  [Merging](#merging).

## Pull request reviews

Every change to code needs an independent
[thermo-nuclear code quality review](.agents/skills/thermo-nuclear-code-quality-review/SKILL.md)
of the PR's final diff before it merges. This holds in every project folder and
whatever the change's size, urgency or author; only the exceptions below are
exempt. The skill is Cursor's guide, kept in this repository under its MIT
licence; this policy authorises agents to run the pass without a separate
request.

- **Independent reviewer:** the reviewer may be a different GitHub identity, or
  a fresh ephemeral sub-session or separate agent session operating under the
  same GitHub identity.
- **Explicit attestation:** record an explicit review attestation in the PR
  discussion (or the PR's **Thermo-nuclear review** section) that names the
  reviewed head commit (full SHA), the independent reviewer or ephemeral
  session (including agent/model when applicable), the findings, and how the PR
  resolved them.
- **Findings:** fix every finding in the same PR. When one is wrong, or its fix
  would make the code worse, record the reason and the evidence in the
  attestation instead. When a fix changes the diff, have the new head reviewed
  before merging.
- **Advisory reviews:** any further reviews (including `CHANGES_REQUESTED`)
  from other agents or reviewers are advisory and never block merging on GitHub.
- **Updating from `main`:** if `main` moves and the branch is updated to take
  it in, re-run project checks. If the diff changed, rerun the independent
  quality review and record a fresh attestation for the new head before
  merging. If the diff did not change, record a short confirmation on the PR
  that the prior attestation still applies to the new head.
- **Exceptions:**
  - **Documentation-only PRs** limited to prose (such as Markdown PR templates
    and prose-only agent guidance) or assets used solely in docs do not require
    a thermo-nuclear review; leave the review checkbox unticked and record
    `N/A (documentation only)`. Changes to code, tests, dependencies, build,
    runtime, CI configuration, agent settings or skill front matter are in
    scope.
  - **Release Please** pull requests and the release workflow's automated
    merges are exempt. If the branch gains any other commit, the normal review
    requirement and a manual merge apply.
  - **Integration merges** (`merge/feat-to-main`) reuse attestations for
    changes already reviewed in their own PRs; review any additional changes,
    conflict resolutions or direct commits.

## Merging

The repository uses trunk-based development with optimistic merging: small
pull requests merge often, each on the strength of its own checks, and a break
on `main` is fixed forward. `main` should not be red, and keeping it green is
best effort. Nothing here locks or serialises merges to guarantee it. The
strict alternative is the "Not Rocket Science Rule", enforced by a merge queue
that tests every merge against the latest `main` first. This repository
deliberately does not follow it, and accepts a small chance that two merges
race and turn `main` red as the price of speed.

- **Green on its own.** A pull request merges when its independent review
  attestation is recorded and its project checks have passed on its own head.
  Do not update a branch only to re-run checks against the latest `main`, and
  do not wait for other pull requests.
- **Project checks.** The checks for every project a change touches must pass
  before it merges. They come from three places.
  - The pre-push hook runs the checks of each project it covers on the
    author's machine ([`scripts/check-push.py`](scripts/check-push.py)), and
    the author says in the pull request that they passed. For the desktop
    app, the Framework and the API it is the only check of the code.
  - A project the hook does not cover, such as the installer, is checked with
    the commands under [Commands](#commands), which the author runs before
    pushing.
  - Presubmit is the hosted checks that run on the pull request. `iOS gate`,
    `lockfiles` and `private terms` report on every pull request.
    `Web app checks` reports when the web app or the API's OpenAPI document
    changes.

  A hosted check that failed, was cancelled or timed out, or that is still
  pending, has not passed. Nor has one of the three that always report when it
  is missing. Read each check's conclusion: `gh pr checks` exits 0 when a
  check was cancelled.
- **`iOS gate`** is the iOS app's presubmit check, in the
  [`iOS app` workflow](.github/workflows/ios.yml). It reports on every pull
  request and runs only what the changed paths need: the iOS layout and
  documentation checks, the mobile core's tests and Tear models when the core
  or the Rust it shares changes, and for a change to the app one build, the
  Unit test plan, the launch smoke tests and a device build. It should finish
  within about ten minutes. When it grows past that, move its slowest step to
  postsubmit.
- **Postsubmit exists for the iOS app only, for now.** The `iOS postsubmit`
  workflow (`.github/workflows/ios-postsubmit.yml`) runs the full iOS suite
  on `main` after each merge that touches the app or the Rust it shares, and
  nightly, without holding up any merge. It repeats the gate's checks and
  adds the Smoke and Acceptance UI test plans. Every other project keeps the
  checks it has: its pre-push checks, the hosted checks above and the Tear
  nightlies. None of them has a postsubmit run or a `red-main` issue yet.
- **Red `main`.** When an `iOS postsubmit` run fails, it opens or updates one
  issue labelled `red-main` that names the failed jobs and the merges since
  the last green run, and the next green run closes the issue. The author of
  the most recent of those merges is the build cop until someone else takes
  the issue. The build cop's top priority is to fix forward with a small
  follow-up pull request, or to revert the merge when a fix is not quick: as
  a guide, not found within an hour. Other pull requests keep merging
  meanwhile. One that touches the failing area should wait for the fix. A
  break on `main` in a project without postsubmit is found by the next
  pre-push check or by a person, and is fixed forward in the same way.
- **Before merging:**
  - Confirm the independent thermo-nuclear review attestation (or a listed
    exception) covers the current PR head. If `main` moved and the branch was
    updated with no change to the diff, confirm the short confirmation is
    recorded on the PR; if the diff changed, rerun the review and post a fresh
    attestation first.
  - For a change to agent instructions, hooks, workflows or task runners,
    confirm that a maintainer's read is recorded in the pull request.
  - Query `gh pr view` for `isDraft`, `mergeable` and `mergeStateStatus`.
    `mergeable` must be `MERGEABLE`. If it is `UNKNOWN`, wait and re-query. A
    `mergeStateStatus` of `DIRTY` runs no CI.
  - If `isDraft` is `true`, stop. Drafts wait for a maintainer read or
    unfinished work; run `gh pr ready` only when the reason for the draft is
    gone (any required maintainer read is recorded and the work is complete) or
    a person asks for it, and never swallow its errors.
  - Check `isDraft` again right before calling `gh pr merge` with
    `--match-head-commit` set to the pull request's current head.
- Keep changes to agent instructions, hooks, workflows and task runners in
  their own pull request. They wait for a maintainer to read them, and a
  feature pull request should not wait with them.

## Commands

Plain `make` or `make help` lists the root targets. From the repository root:

- `make build`, `make test`, `make check`, `make format`, `make fmt-check`,
  `make lint`, `make quality` and `make audit` run in the Framework first,
  then the desktop.
- `make release-check` checks release tooling and is also part of root
  `make check`. `make hooks` installs the prek hooks on a fresh checkout.
- `make stack-up` runs the API with the web app on SQLite, and IRC, from the
  root `compose.yaml` on loopback with demo data, and `make stack-reset`
  removes them. `make stack-up DATABASE=postgres` runs the API on PostgreSQL. See [Run the whole system locally](README.md#run-the-whole-system-locally).
- Other targets are forwarded to the desktop Makefile, so `make run` also
  works from the root.

Run project commands from the owning folder.

| Project | Everyday commands |
| --- | --- |
| Framework | `mise install`, `make build`, `make test`, `make check`, `make quality`. Run `make audit` after dependency changes. |
| Desktop | `mise install`, `make run`, `make test`, `make check`, `make quality`. Use `make interfaces` for the headless product interface and `MISE_ENV=terminal make check-terminal` for the terminal. Run `make audit` after dependency changes. |
| IRC | `docker compose config --quiet` validates the configuration. `docker compose up --build -d` starts the server. |
| API | `bun install --frozen-lockfile` installs pinned dependencies. Run `bun test` and use the scripts in `package.json` for linting, type checking and running the API. `bun run` lists them. |
| Web app | `mise run deps` installs pinned dependencies and `mise run check` runs everything a pull request must pass. `mise run dev` starts Vite on `http://localhost:5173` against the API from `make stack-up`, and `mise run dev:mock` runs without an API. Run `mise run api-types` after changing `subspace-api/openapi.json`, and `mise run e2e` for the browser tests. |
| iOS app | `mise install`, `make project`, `make build`, `make test`, `make smoke`, `make check`. |
| Installer | Use `bash -n` and `shellcheck` on changed scripts, including the root `install.sh`. Run `python3 -B subspace-installer/tests/policy_test.py` (Python 3.10 or later). Follow the installer README for the fleet setup commands and VM checks, and INSTALL.md for the host installer. |

See the project guidance for prerequisites, integration checks and release
commands. For changes across projects, run the checks in each affected folder
and exercise the shared behaviour with the local stack.

## Background refreshes in the desktop app

For every desktop page or panel, show the last valid cached data for the
current account and scope immediately. Refresh in the background while that
content stays mounted. Compare responses with the displayed data and update
only what changed. Preserve selection, scroll position, focus and unsaved
edits during refresh. Show a loading placeholder only when there is no
usable data. Keep the last valid data visible through transient failures and
clear it if the account, scope or access changes. Verify that pending,
unchanged and changed responses do not make populated content flash.

## Deeper guidance

- [Desktop AGENTS.md](subspace-desktop/AGENTS.md) and
  [documentation index](subspace-desktop/docs/README.md).
- [Framework AGENTS.md](subspace-framework/AGENTS.md) and
  [documentation index](subspace-framework/docs/README.md).
- [Design guide](subspace-framework/docs/design-guide.md): how every Space
  is laid out, the shell anatomy image, and the checklist reviewers use on
  UI screenshots.
- [Desktop agent skills](subspace-desktop/.agents/skills) and
  [Framework agent skills](subspace-framework/.agents/skills) hold the local
  checklists and specialised workflows.
