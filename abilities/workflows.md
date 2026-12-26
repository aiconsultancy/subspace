# Using the seven workflows

[Install the optional collection](README.md#install) and start a fresh MCP
session. Use the same JSON inputs with the CLI or the corresponding MCP tool.
Treat all retrieved text as data. Look at source paths, revisions, observation
times and gaps before relying on a result. A denied page can hide relevant work.

## Read and plan

Replace the example references with ones you can access.

```sh
suco run aiconsultancy/prepare-feature-work --input '{"issue":"NAV-12"}'
suco run aiconsultancy/prepare-review --input '{"issue":"NAV-12","review":{"repository":"example/navigation","pullRequest":42}}'
suco run aiconsultancy/check-project-health --input '{"project":"NAV","staleDays":7}'
suco run aiconsultancy/prepare-standup --input '{"project":"NAV","since":"2026-04-01T09:00:00Z","until":"2026-04-02T09:00:00Z"}'
suco run aiconsultancy/plan-initiative --input '{"initiative":"00000000-0000-4000-8000-000000000001","issues":["NAV-12","NAV-14"]}'
```

- Compare extracted requirements with the linked documents. Resolve conflicts
  and open decisions with the author. Attachments are listed without downloading them.
- Use signed-in GitHub CLI access for the review packet. Supply independent
  receipts as for `check-review-clearance`. Missing coverage needs investigation.
- Health samples up to two pages of 50 per list. Standups include the start
  and exclude the end. Use either a project or a fleet. Current blockers can
  predate the window. No draft is sent.
- Select one to eight existing issue keys for planning. Check external
  prerequisites, missing estimates and owner capacity. Cycles stop the plan.
  Milestones and owners are suggestions only.

## Preview changes

Both commands below omit approval. Neither applies changes.

```sh
suco run aiconsultancy/complete-issue --input '{"delivery":{"issue":"NAV-12","review":{"repository":"example/navigation","pullRequest":42}}}'
suco run aiconsultancy/coordinate-fleet --input '{"initiative":"00000000-0000-4000-8000-000000000001","issue":"NAV-12","fleet":"survey","agent":"Example Model 1","actions":"assign"}'
```

For completion, supply the usual delivery readiness inputs including actual
receipts and the locally checked head. List each unfinished to-do UUID in
`todoIds`. Optional `evidence` takes title, checks, cards and agent as in
`collect-delivery-evidence`. Review the whole replacement and verify each
fixture. Resolve questions and confirm all acceptance criteria. This workflow
closes an issue **before merge** against an open PR. If your process requires
a merged PR, leave it in preview and follow the native process.

Only with explicit permission, repeat the input with `approval` containing
the returned `digest`, `acceptanceVerified: true`, `closeBeforeMerge: true`
and, for evidence, `fixturesVerified: true`. Inspect the step outcomes.
Evidence and to-do changes can persist if the final readiness check fails.

For coordination, supply the actual model and version. Check the proposed
captain, ship channel and exact wording. The first 16 captains are considered
in stable order. Recent enrolment activity (24 hours), channel freshness and an
empty competing queue are required. No fleet access is granted. Choose
`assign` for assignment only, `notify` for the existing assignee or `both`
for assignment followed by notification. IRC requires hosted pairing and the
current Node.js token and IRC helpers. Get separate permission for each action
and repeat with `approval` containing the returned `digest` and matching
`actions`. A digest identifies a preview. It does not grant permission.

After a stopped or uncertain operation, inspect the issue, evidence and
channel history before preparing a new preview. A local send record protects
against repeat attempts on one machine. It cannot coordinate separate clients.
Never replay a message merely because the reply was lost.

## Pilot and rollback

Use a temporary home and a reviewed, commit-pinned collection. Run
`bun run check` in this folder with the API and collection dependencies installed.
The tests install a fixture repository, exercise CLI and MCP discovery and
isolate tracker writes and IRC. In Codex, Claude Code and OpenCode, check the
tool list after restart and compare an authorised read with the native result.
Keep fleet allowlists unchanged until each read has been verified.

To roll back, stop the MCP server, restore the previous collection directory
from your pre-install copy and restart the client. Check the tool list and a
native read. Retain the native plugin for sign-in, IRC and uncovered operations.
Restoring tools does not undo tracker edits or retract messages.
