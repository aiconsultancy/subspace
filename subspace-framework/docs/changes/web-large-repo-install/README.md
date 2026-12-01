# Web Space installs from large repositories

## Intent

A person should be able to install a web Space folder from a GitHub
repository whose archive is larger than the old 64 MiB cap.

## Spec

- The config-only `github.packageDownloadLimitMiB` (default 300, 1 to 1024)
  caps repository, release and local ZIPs.
- With a **Board directory**, the bound GitHub client authorises again. The
  authenticated Trees API resolves the pinned commit tree, walks the literal
  folder path through bounded non-recursive metadata, then validates the
  selected subtree's sizes, entry count and path types. This completes before
  Git performs any network fetch, including the initial filtered fetch. The
  import fails closed when the metadata is truncated or does not match the
  pinned Git tree.
- Git then fetches only the resolved commit with a sparse checkout. It requests
  depth 1 and a `blob:none` filter. After the fetch, path-only Git `ls-tree`
  checks the folder tree SHA and every selected path, mode and object against
  the preflight. The check does not use `-l` and cannot trigger a lazy
  blob-size fetch before the budget is known.
- Sparse selection is case-sensitive even on a case-insensitive filesystem.
  The checkout verifies the pinned commit, a one-commit history and that the
  materialised paths and sizes exactly match the preflight tree. A filter
  warning is watched while Git runs and stops the fetch early, but that check is
  sampled rather than a hard transfer ceiling. The local
  `remote.origin.partialclonefilter` hint is not treated as proof because Git
  writes it even when the server ignores it.
- The client test suite also checks that at least one unselected blob stays
  missing. That missing-object assertion is test evidence, not a per-install
  production verification.
- Folder installs use the public GitHub API and github.com. A binding for any
  other API origin fails closed rather than fetching the same repository from
  a different origin.
- Tree-mode checks reject symlinks and gitlinks in the folder and its
  ancestors. The tree listing bound covers every documented entry and path
  maximum, not a smaller fixed size.
- Tree metadata responses are capped at 8 MiB. GitHub truncates recursive tree
  responses near 7 MB, so an oversized listing fails closed instead of being
  treated as complete.
- The credential goes to Git only through the child's environment
  configuration, never in arguments, URLs, files or logs.
- The ZIP fallback happens only when Git is missing.

This is a breaking change: `core::config::GitHub` gains
`package_download_limit_mib` and is `non_exhaustive`. Build one with
`GitHub::default()` and set its fields.

## Delivery

Client tests cover the cap, the metadata preflight, the path-only Git check,
the sparse fetch, the tree checks and the credential's path, with a fake Git.
Web Space tests cover the install paths and their errors, and a benign mock
test verifies the API preflight completes before the Git tool starts. The web
Space's help describes the setting. On macOS, a proven unprovisioned
`/usr/bin/git` launcher is probed locally before metadata, so it is treated
like missing Git and the existing bounded ZIP fallback runs even when the
metadata endpoint is unavailable.

## Residual

The tree preflight is bounded and fails closed on truncation, but Git's
transport and scratch usage remain server-decided. The early filter-warning
stop is sampled, so it is not a hard byte or scratch ceiling. A server that
reports filter support without honouring it can still send more than the
selected folder, and the archive cap does not bound those bytes or Git's
temporary storage.

Git may fill selected blobs lazily during checkout after the budget passes.
Git 2.56 batches the needed objects into one fetch, but older supported versions
can issue more requests, so a folder with many files may take longer. A second
explicit fetch would either download unselected blobs or depend on
server-specific arbitrary-object fetch.

## Tasks

- [x] The download cap and its setting.
- [x] The pinned sparse checkout and its checks.
- [x] Web Space install and help.
