# Hidden sub-issue recovery

My issues can count a person's open sub-issues while the current list hides
them. When a list is empty and its scoped count confirms hidden matches,
Issues shows the count and offers **Show sub-issues**. The action uses the
toolbar's saved switch and keeps the selected view, project and filters. A failed
or loading list has its own feedback. Search keeps its existing recovery
actions.

## Verification

The Issues render test exercises the recovery against a fixture API. It
checks that the action reveals a matching child whose tracker is outside the
view, keeps the priority filter and leaves a genuinely empty result alone.

The Twilight Two captures use a fictional fixture with nine owner-only
sub-issues. Their tracker belongs to someone else.

![Before, the list only shows empty groups](evidence/before.png)

![The empty view explains why its match is hidden](evidence/recovery.png)

![The same view shows the matching sub-issue after the action](evidence/revealed.png)
