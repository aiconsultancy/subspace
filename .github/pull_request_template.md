## Summary

<!-- What changed and why. Link the issue (such as NAV-12) and the change record. -->

## Checklist

Run through this before opening the pull request and again before merging.
See [Ways of working](https://github.com/aiconsultancy/subspace/blob/main/subspace-desktop/docs/ways-of-working.md#before-opening-or-merging-a-pull-request).

- [ ] Commits are conventional (`type(scope)!: summary`), one logical change each, rebased with no merge noise
- [ ] Pre-push checks pass for the changed projects. Markdown-only changes run documentation checks where configured.
- [ ] Change record under `subspace-desktop/docs/changes/<slug>/` (intent, spec, delivery, tasks)
- [ ] New or moved pages under `docs/` are linked from `docs/README.md`; guides, `docs/mcp.md` and `docs/cli.md` match the behaviour
- [ ] Visual changes: create Capn review cards from before and after fixture captures. Embed the cards and link to their source captures under **Screenshots**, using commit-pinned URLs (see [UI change evidence](https://github.com/aiconsultancy/subspace/blob/main/subspace-desktop/AGENTS.md#ui-change-evidence)), or write "no UI change". Integration merges into `main` embed each included change's key cards or link the pull requests that carry them. A pull request with visual changes and no review cards is not ready to merge. Before the issue is completed, the same cards are its single evidence entry for this pull request, with the PR URL, head commit and checks, edited in place when the head moves; work with nothing visual records its checks there instead (see the [`subspace-evidence` skill](https://github.com/aiconsultancy/subspace/blob/main/agent-skills/skills/subspace-evidence/SKILL.md)).
- [ ] Screenshots compared with the [design guide](https://github.com/aiconsultancy/subspace/blob/main/subspace-framework/docs/design-guide.md#reviewing-a-ui-change)'s shell anatomy and review checklist: same zones, one text edge, strips aligned, views in the navigator, state in the status bar, or "no UI change"
- [ ] UI follows the [component rules](https://github.com/aiconsultancy/subspace/blob/main/subspace-framework/docs/ui-components.md#rules): GPUI Kit component first, then a shared component built from GPUI Kit, custom last with its reason recorded; every new or changed component has its Component gallery card and catalogue name
- [ ] Breaking changes (settings, config keys, CLI commands, MCP tools, stored state) are marked with `!` and a `BREAKING CHANGE:` footer
- [ ] Dependency changes: `mise run audit` passes
- [ ] No version, changelog entry or release tag changed by hand: Release Please's pull requests do that
- [ ] **Before merging:** independent [thermo-nuclear code quality review](https://github.com/aiconsultancy/subspace/blob/main/.agents/skills/thermo-nuclear-code-quality-review/SKILL.md) completed for the final diff and every finding resolved, with an explicit review attestation recorded in the PR (see [Pull request reviews](https://github.com/aiconsultancy/subspace/blob/main/AGENTS.md#pull-request-reviews))
- [ ] If this adds or changes a board: [board checklist](https://github.com/aiconsultancy/subspace/blob/main/subspace-framework/docs/board-checklist.md) is completed in the change record, with each item implemented or "not applicable because …"

## Thermo-nuclear review

- [ ] Independent thermo-nuclear code quality review completed for the current PR head, and every finding fixed or answered with evidence below.

**Reviewed head SHA (full commit SHA)**

**Independent reviewer or ephemeral session (include agent/model when applicable)**

**Findings and resolution**

Leave the checkbox unticked and enter `N/A (documentation only)` if the full diff changes only documentation, as the [exceptions](https://github.com/aiconsultancy/subspace/blob/main/AGENTS.md#pull-request-reviews) define it. If the branch is updated from `main` without changing the diff, record a short confirmation that the prior attestation still applies to the new head; if the diff changed, rerun the independent review and update the attestation.

## Screenshots

<!-- Fixture captures only, showing the shared sample data (subspace-web/docs/sample-data.md). Add these same cards to the linked issue as its one evidence entry for this pull request, not as attachments or in a comment, and update that entry when the head moves. See the subspace-evidence skill. -->
<!-- ![caption](https://github.com/aiconsultancy/subspace/blob/<commit-sha>/subspace-desktop/docs/changes/<slug>/evidence/<file>.png?raw=true) -->
