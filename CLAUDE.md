@AGENTS.md

## UI work

UI work in any Space follows the
[design guide](subspace-framework/docs/design-guide.md): the workspace
shell's zones and rules, built from the shared components. Compare your
screenshots with its shell anatomy image before asking for review.

Borders on cards, tiles, panels, callouts, notices and popovers are even on
every side. Never add a thicker or coloured left edge (a side stripe or accent
bar). See the rule in [Working rules](AGENTS.md#working-rules).

## Pull request reviews from Claude Code

Before merge, obtain and record the two independent reviews described in
[Pull request review clearance](AGENTS.md#pull-request-review-clearance).
Use medium effort or higher for both, and record one row per review run under
**Reviews**, including any that is not clear. A fresh, isolated read-only
subagent or restricted CLI reviewer counts when it runs an allowed model under
the conditions there, and it starts outside the PR's checkout so that no
`AGENTS.md`, `CLAUDE.md`, rules, skills, hooks, MCP configuration or settings
from the change load. A subagent of a session running in the PR's checkout does
not qualify; launch the reviewer from a session or process started outside the PR's checkout.

The repository's review script is optional. If its launcher cannot start a
model, run that model or another allowed model under the pairing rules through
another read-only route and record the actual review under **Reviews** in the PR.
