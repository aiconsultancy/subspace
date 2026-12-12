# Access owner spike (not for merging)

A macOS Swift package that compiles the app's unchanged Issues models, service, fake and view
models (symlinked from `Subspace/Issues/`) beside a proposed single owner:

- `Sources/Issues/AccessOwner/IssuesStore.swift`: one store per paired identity. Every service
  call goes through `perform`; `settle` is the only place that decides whether a result still
  applies and what an error means.
- `Sources/Issues/AccessOwner/Session.swift`: `DraftStore`, `PairedSession` and `AppSession`.
- `Sources/Issues/MarkdownShim.swift`: stands in for the iOS-only Markdown renderer.

Run it with:

```sh
swift test
```

`InterleavingTests` runs the same randomised interleavings against the new owner and against
the current view models. The write-up is in the orchestration folder
(`spike-access-owner.md`).
