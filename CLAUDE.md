@AGENTS.md

## UI work

UI work in any Space follows the
[design guide](subspace-framework/docs/design-guide.md): the workspace
shell's zones and rules, built from the shared components. Compare your
screenshots with its shell anatomy image before asking for review.

## Pull request reviews from Claude Code

Before merge, obtain and record the two independent reviews described in
[Pull request review clearance](AGENTS.md#pull-request-review-clearance).
Use medium effort or higher for both. A fresh, isolated read-only subagent or
restricted CLI reviewer counts when it runs an allowed model under the
conditions there.

The repository's review script is optional. If its launcher cannot start a
model, run that model or another allowed model under the pairing rules through
another read-only route and record the actual review under **Reviews** in the PR.
