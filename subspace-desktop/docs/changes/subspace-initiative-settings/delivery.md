# Delivery

The native Settings shell hosts one account-dependent product group. The
Initiatives page uses the existing Subspace API for the administrator's changes.
Application preferences still use the Settings dialog's Save and Cancel. Initiative
changes apply when their own action completes.

## Screenshots

The captures use the Twilight Two theme and local fixtures for the Subspace
API and GitHub.

- [Settings navigation comparison](evidence/navigation-review.png)
- [Initiative list](evidence/initiatives.png)
- [Fleet and repository settings](evidence/initiative-detail.png)

## Verification

- Added and removed a repository from an initiative with two fleets. The open
  PRs navigator reflected each edit while Settings was still open. After
  removal, Review requested still listed the repository under Other repositories.
  [Repository added](evidence/repository-added.png) · [Repository removed](evidence/repository-removed.png)
- The SQLite API tests covered versioned initiative writes and repository links.
  The native client tests exercise the edit requests and stale detail reads.
- Created an initiative, selected two fleets, changed the primary fleet,
  and saved the assignment. [Created initiative](evidence/initiative-created.png) · [Saved fleets](evidence/fleets-saved.png)
- The GitHub-only build shows Application and Spaces in Settings. PRs and
  Actions loaded the configured GitHub repositories, and Fleet Console
  connected to its manually configured local Fleet API.
  [GitHub-only Settings navigation](evidence/navigation-no-api.png)
- Desktop and Framework `make check` passed. Both workspaces passed
  `mise run quality` with zero new findings.
