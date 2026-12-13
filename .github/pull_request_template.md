## Summary

<!-- What changed and why. Link the issue (such as NAV-12) and the change record. -->
<!-- Describe the change; put review findings and fixes only under **Reviews**. -->

## Checklist

Run through this before opening the pull request and again before merging.
See [Ways of working](https://github.com/aiconsultancy/subspace/blob/main/subspace-desktop/docs/ways-of-working.md#before-opening-or-merging-a-pull-request).

- [ ] Commits are conventional (`type(scope)!: summary`), one logical change each. Once review has started, the branch takes in `main` by a merge, not a rebase
- [ ] Pre-push checks pass for the changed projects. Markdown-only changes run documentation checks where configured.
- [ ] Change record under `subspace-desktop/docs/changes/<slug>/` (intent, spec, delivery, tasks)
- [ ] New or moved pages under `docs/` are linked from `docs/README.md`; guides, `docs/mcp.md` and `docs/cli.md` match the behaviour
- [ ] Visual changes: create Capn review cards from before and after fixture captures. Embed the cards and link to their source captures under **Screenshots**, using commit-pinned URLs (see [UI change evidence](https://github.com/aiconsultancy/subspace/blob/main/subspace-desktop/AGENTS.md#ui-change-evidence)), or write "no UI change". Integration merges into `main` embed each included change's key cards or link the pull requests that carry them. A pull request with visual changes and no review cards is not ready to merge. Before the issue is completed, the same cards are its single evidence entry for this pull request, with the PR URL, head commit and checks, edited in place when the head moves; work with nothing visual records its checks there instead (see the [`subspace-evidence` skill](https://github.com/aiconsultancy/subspace/blob/main/agent-skills/skills/subspace-evidence/SKILL.md)).
- [ ] Screenshots compared with the [design guide](https://github.com/aiconsultancy/subspace/blob/main/subspace-framework/docs/design-guide.md#reviewing-a-ui-change)'s shell anatomy and review checklist: same zones, one text edge, strips aligned, views in the navigator, state in the status bar, or "no UI change"
- [ ] UI follows the [component rules](https://github.com/aiconsultancy/subspace/blob/main/subspace-framework/docs/ui-components.md#rules): GPUI Kit component first, then a shared component built from GPUI Kit, custom last with its reason recorded; every new or changed component has its Component gallery card and catalogue name
- [ ] Breaking changes (settings, config keys, CLI commands, MCP tools, stored state) are marked with `!` and a `BREAKING CHANGE:` footer
- [ ] Dependency changes: `mise run audit` passes
- [ ] No version, changelog entry or release tag changed by hand: Release Please's pull requests do that
- [ ] **Before merging: first review clear** (Gemini 4 Neon, GPT-6.2 Sol or Claude Opus 5.5) at medium effort or higher, covering the commits that [Pull request review clearance](https://github.com/aiconsultancy/subspace/blob/main/AGENTS.md#pull-request-review-clearance) requires, recorded under **Reviews**
- [ ] **Before merging: second review clear** (another of Gemini 4 Neon, GPT-6.2 Sol or Claude Opus 5.5, different from the first; or, when neither other is available, GPT-6.1 Terra, Claude Sonnet 5.5, Gemini 4 Hydrogen or DeepSeek V4.1 Flash) at medium effort or higher, covering the same commits, recorded under **Reviews**
- [ ] If this adds or changes a board: [board checklist](https://github.com/aiconsultancy/subspace/blob/main/subspace-framework/docs/board-checklist.md) is completed in the change record, with each item implemented or "not applicable because …"

## Thermo-nuclear review

- [ ] Thermo-nuclear code quality review completed, with evidence that is valid for the current PR head.

**Reviewed head SHA (full commit SHA)**

**Reviewer (include model for agent reviews)**

**Outcome or evidence link**

Leave the checkbox unticked and enter `N/A (documentation only)` in the
outcome field if the full diff changes only documentation. Leave the reviewed
head and reviewer blank for that outcome. The evidence stays valid through
clean merges of `main`: merges of `main` for which
`git show --remerge-diff --format= <merge commit>` prints nothing. If the
branch gains any other commit, clear the checkbox and update the evidence
after reviewing the new commits.

## Reviews

Both independent reviews must clear every commit on the branch before merging. A clean merge of
`main`, one for which `git show --remerge-diff --format= <merge commit>` prints nothing, needs no
review. Any other merge of `main` and the changed commits after a rewrite need only one of the two
reviewers. Fresh, isolated read-only
subagents and restricted CLI reviewers count, under the conditions in
[Pull request review clearance](https://github.com/aiconsultancy/subspace/blob/main/AGENTS.md#pull-request-review-clearance).
Record the model, method and effort actually used, one row per review run,
including any that is not clear. If the second review uses a
fallback model, add a one-line reason naming why neither of the other two was available.

| Reviewer | Effort | Method | Target and merge base | Reviewed range and head | Verdict | Findings and resolution |
| --- | --- | --- | --- | --- | --- | --- |
| First review (model) | | | | | | |
| Second review (model) | | | | | | |

## Screenshots

<!-- Fixture captures only. Add these same cards to the linked issue as its one evidence entry for this pull request, not as attachments or in a comment, and update that entry when the head moves. See the subspace-evidence skill. -->
<!-- ![caption](https://github.com/aiconsultancy/subspace/blob/<commit-sha>/subspace-desktop/docs/changes/<slug>/evidence/<file>.png?raw=true) -->
