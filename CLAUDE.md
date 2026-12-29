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

Every change to code needs an independent
[thermo-nuclear code quality review](.agents/skills/thermo-nuclear-code-quality-review/SKILL.md)
of the PR's final diff, with every finding resolved, before it merges. See
[Pull request reviews](AGENTS.md#pull-request-reviews). The independent
reviewer may be a different GitHub identity, or a fresh ephemeral sub-session
or separate agent session operating under the same GitHub identity. Record an
explicit review attestation in the PR discussion (or the PR's
**Thermo-nuclear review** section) naming the reviewed head commit, reviewer or
ephemeral session (including agent/model), findings, and how the PR resolved
them.
