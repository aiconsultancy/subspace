# Delivery

The GitHub Spaces observe one selected-initiative repository read. The
Subspace API returns linked repositories and GitHub supplies the data
available to the selected GitHub account. The person's starred repositories
continue to come from GitHub settings.

## Screenshots

Both captures use the same local GitHub fixtures, favourite repositories
and Twilight Two theme. The reviews show the navigator at the same size
on clean main and the changed build.

- [PRs comparison](evidence/prs-review.png) · [Before](evidence/prs-before.png) · [After](evidence/prs-after.png)
- [Actions comparison](evidence/actions-review.png) · [Before](evidence/actions-before.png) · [After](evidence/actions-after.png)

## Verification

- Switched the initiative in Actions from Navigation console to Design
  Studio. PRs, Issues and Channels showed the same selection. Channels
  joined the design channel in the loopback IRC fixture. Actions dropped the
  previous initiative's unstarred repo. Review requested still included
  its PRs under Other repositories.
  [PRs after switching](evidence/prs-initiative-changed.png)
- Switched to Observatory from Issues with the GitHub navigators hidden.
  Both toolbar pickers followed the choice. Observatory has no linked
  repositories, so All open and Actions loaded the saved favourites.
- Started the native app with the no-API product configuration. All open
  and Actions loaded the two saved favourites. Review requested still
  included a third repository.
- Regression tests cover GitHub-wide personal searches, the combined
  All open query, case-insensitive deduplication, a missing initiative
  endpoint, and late Actions results after a repository goes out of scope.
- The Desktop `make check` suite and `mise run quality` passed.
