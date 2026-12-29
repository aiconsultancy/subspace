# Pull request status filters

Approval and a passing build used the same mark. Show the review outcome
and the state of checks in words, and include both in the spoken row name.

The existing toolbar menu narrows the loaded items before repository
folding. Switching to **Needs my review** uses the personal GitHub view.
Repository policy alone cannot establish who must review a pull request.
The menu does not write preferences or change the search index.

The existing Space uses the shared menu, rows and workspace. No new board,
component, backend, permission or contract is needed. Tests cover keyboard
selection, counts, clearing the filter and the personal view. In the Twilight
Two fixture, choose **Failing checks**, verify the matching rows, then
choose **All statuses** to restore the list.

[Before](evidence/before.png) · [After](evidence/after.png) · [Comparison](evidence/review.png)

[Status menu](evidence/menu.png) · [Filtered list](evidence/filtered.png) · [Filter comparison](evidence/filter.png)
