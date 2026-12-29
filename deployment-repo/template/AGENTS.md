# Working in the @@NAME@@ deployment repository

This repository holds @@NAME@@'s Subspace configuration and deployment only.
Read `README.md` first.

## Rules

- **Never commit a secret**: no token, password, private key, certificate,
  database URL with a password, enrolment token or OAuth client secret.
  Secrets live in the cloud's secret store, a password manager or on the
  fleet VM; refer to them here by name and location. Public IDs (API
  addresses, sign-in client IDs, tenant and subscription IDs, repository
  names) may be committed.
- **Configuration and deployment only.** Change Subspace or Stargate
  upstream, then move the pin in `pins.json` (`scripts/update-pins.py`). Do
  not copy their source in.
- **The agent kit is copied, never edited**: `.claude/skills/`,
  `.agents/skills/subspace-*` and `agent-kit/bin/` come from the Subspace pin
  through `scripts/agent-kit.py sync`, and CI fails when they differ.
- **Deploy only what is pinned and reviewed.** Run the installer from a
  Subspace checkout at the pinned commit, with the Stargate pin, after a dry
  run. Ask a person before anything hard to undo or outward-facing.

## Pull request reviews

Never commit directly to `main`. Branch from the latest `main` and keep
branches short-lived. Every change needs an independent
[thermo-nuclear code quality review](https://github.com/aiconsultancy/subspace/blob/main/.agents/skills/thermo-nuclear-code-quality-review/SKILL.md)
of the PR's final diff before it merges, whatever its size, urgency or author.
Only a PR that changes nothing but prose documentation is exempt: record
`N/A (documentation only)`. Changes to agent settings or skill front matter are
not documentation. Fix every finding, or record the reason and the evidence
when one is wrong or its fix would make things worse.
The independent reviewer may be a different GitHub identity, or a fresh
ephemeral sub-session or separate agent session operating under the same GitHub
identity. Record an explicit review attestation in the PR discussion that names
the reviewed head commit (full SHA), the independent reviewer or ephemeral
session (including agent/model when applicable), the findings, and how the PR
resolved them. Any further reviews (including `CHANGES_REQUESTED`) from other
agents or reviewers are advisory and never block merging on GitHub. If `main`
moves, rebase onto `origin/main` and re-run checks; if the diff changed, rerun
the independent quality review and post a fresh attestation for the new head
before merging, or if the diff did not change, record a short confirmation on
the PR that the prior attestation still applies to the new head.

## The tracker and the fleet

- Use the Subspace MCP server (`subspace`, registered in `.mcp.json`,
  `.codex/config.toml` and `opencode.json`) and follow the
  `subspace-tracker` skill: call `subspace_whoami` first; as a person's
  agent, start everything you write with
  `**On behalf of <Name> (<your model and version>):**`; search before you
  create; one issue per working session. If the server is missing or answers
  401, the person runs the set-up in the README; never ask for a password or
  a code.
- Talk to the fleet with the `subspace-irc` skill, running this
  repository's own helper with its settings, from the repository's root:
  `node agent-kit/bin/subspace_irc.mjs --config agent-kit/agent.json …`.
  You speak with the person's account, which the fleet's agents obey: post
  only what they asked for or approved, with the `--as` marker, and never a
  secret.
- Record decisions in the tracker with `subspace_log_decision`, with the
  actual maker and their evidence, and link the issue they belong to.
- Record a pull request's evidence with the `subspace-evidence` skill. Run
  its preflight first, from the repository's root:
  `node agent-kit/bin/subspace_evidence.mjs --config agent-kit/agent.json doctor --capture desktop`
  (repeat `--capture` for `web` or `ios`). Before an issue is completed, it
  gets one evidence entry per pull request, with its URL, head commit, the
  checks run and the same review cards the pull request embeds, or a note
  of the checks when nothing is visual. Update that entry when the head
  moves or cards change; never add a second one, and never put the cards in
  attachments, comments or the description. Capture fixture data only.
