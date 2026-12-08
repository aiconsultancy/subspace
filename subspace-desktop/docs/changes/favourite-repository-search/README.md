# Organisation search for favourite repositories

The shared picker in **PRs › Repositories…** and **Settings › Add repository…**
starts with repositories the active GitHub account can access through its
organisation memberships. It loads the full membership inventory in the
background and matches typed names locally. **Search all GitHub** uses the
wider GitHub search with the current query. Each new picker starts with
organisation search selected.

Existing favourites can be managed in either scope. The PRs picker saves
each star immediately, and Settings applies changes on Save. The PRs
**Favourites only** filter continues to control which pull requests are shown.

## Verification

The client tests exercise organisation membership and pagination. The
picker tests cover local filtering, an empty inventory and saved favourites.
The PRs interaction test types a query in the organisation scope, expands
the current search, and stars a repository from the wider results.

The Twilight Two fixture captures show [the original search](evidence/before-query.png),
[the default repository list](evidence/organisation-repositories.png), and
the same query in [organisation search](evidence/organisation-query.png)
and [all GitHub](evidence/all-github.png). The
[Settings picker](evidence/settings-organisation-picker.png) uses the same
default and keeps the number shortcuts on the repositories.

![The PRs picker before and after organisation search became the default](evidence/search-scope-review.png)

## PRs Space checklist

- The existing toolbar action and keyboard shortcut open the shared menu.
  The Component gallery demonstrates the same scoped picker. The Space's Help
  guide covers the new control.
- The picker continues to use the Space's registered account and shared
  favourites. The scope lasts for the open picker. Network reads run in the
  background, with visible loading, empty and error states.
- The existing registration, workspace layout, shell search, stored
  configuration, app tools, chat context, notifications, contracts and
  diagnostics require no changes for the new picker scope.
