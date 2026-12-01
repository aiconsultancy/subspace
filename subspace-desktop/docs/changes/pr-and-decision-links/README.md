# Links in PRs and Decisions

## Intent

Make linked screenshots easy to scan in a pull request, and let readers
follow references in Decisions directly from the prose.

## Behaviour

- A linked screenshot in a PR table shows its label as one link.
- Document, pull request, issue and decision references in decision prose
  use the shared navigation for their destination. Existing Markdown links
  still work. Code examples keep their literal references.
- The decision form suggests linked issues, tags and accepted predecessor
  decisions as the author types.
- Either side dock can widen to half the window when there is room.

## Verification

- [Decisions board checklist](tasks.md) covers the navigation integration.
- Regression tests cover references in prose, existing links and code.
- The isolated desktop fixture opened the pinned document revision, the
  pull request, the issue and the referenced decision from inline links.
- The navigator and inspector each reached 720 px independently. The centre
  pane remained visible during both drags and kept 320 px when both docks
  requested half the window.
- A drag test starts from each dock's narrowed edge and confirms an outward
  drag increases its saved width.

## Captures

The fixture runs in Twilight Two at 1,440 × 900 logical pixels.

| View | Before | After |
| --- | --- | --- |
| Screenshot links in the PR description | [Before](evidence/pr-links-before.png) | [After](evidence/pr-links-after.png) |
| Navigator after dragging to the midpoint | [Before](evidence/navigator-before.png) | [After](evidence/navigator-after.png) |
| Inspector after dragging to the midpoint | [Before](evidence/inspector-before.png) | [After](evidence/inspector-after.png) |
| Reference links in a decision | [Before](evidence/decision-links-before.png) | [After](evidence/decision-links-after.png) |

[Both docks requesting half the window](evidence/both-docks-after.png)

The decision form captures use a 1,400 × 1,100 window for the expanded fields.

- [Decision form before autocomplete](../decision-authoring/evidence/new-decision.png)
- [Linked issue suggestions](evidence/issue-suggestions.png)
- [Tag suggestions](evidence/tag-suggestions.png)
- [Accepted predecessor suggestions](evidence/predecessor-suggestions.png)
