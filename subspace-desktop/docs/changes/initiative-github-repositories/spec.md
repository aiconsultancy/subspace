# Specification

- PRs and Actions observe the same account-scoped initiative catalogue as
  Channels and Issues. Their picker uses the standard initiative menu and
  moves to the toolbar when the navigator is hidden.
- Read the selected initiative's repository catalogue. Show linked
  repositories first, then favourites. A repository linked and starred
  appears once with its star.
- All open and Actions load the combined set. Mine, Review requested and
  Involved keep their GitHub account searches and respect the person's
  optional Favourites only setting.
- Drop the previous initiative's scoped results as the selection changes.
  Keep results for favourites in the new scope. An API without the
  repository catalogue leaves PRs and Actions on their GitHub-only paths.
- Keep the last confirmed repositories during a temporary API failure for
  the same account and initiative. Reopening a GitHub Space retries a
  failed repository read. An older PR search cannot replace a newer read
  when the person switches away and back.
