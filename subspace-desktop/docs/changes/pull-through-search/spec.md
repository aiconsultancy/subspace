# Pull-through search

## Intent

Make content that Spaces fetch available to app-wide Search and agent tools.
Issues and Decisions keep using their API searches in their own toolbars.

## Specification

- Publish fetched tracker issues, decisions, projects and milestones to the
  existing local board store. Show retained details while the API revalidates
  the record. The API still supplies the results and counts for toolbar
  filters.
- Index runs, deployments and releases fetched by Actions under the verified
  GitHub account and configured repositories. Opening a cached hit loads the
  current board. Older hits can open on GitHub. Workflow commands use live
  rows. Live run polling writes fresh records to the same index.
- Observe cache writes while global Search is open and refresh the submitted
  results. Each Space retains its own cache switch, retention and size limits.
- Offer scoped MCP reads for Issues, Decisions, Projects and Actions.
  Tracker reads use the running app's API account. Actions uses its live
  GitHub selection in the desktop and the work identity in headless mode. The hosted tracker MCP serves tracker writes.
- Provision the configured ONNX model during desktop startup. The model is
  optional at search time, and BM25 works during download and after failure.

## Delivery and checks

- Exercise API-backed toolbar queries, cache restore, child issue search,
  global results and account isolation using synthetic records.
- Compare the product's compiled MCP catalogue with the Spaces audit.
- Exercise startup provisioning with a fake model and run the pinned ONNX
  download and native inference probe on a supported build.

## Board checklist

Applies to Issues, Decisions, Projects and Actions. See the [Spaces audit](../../spaces-audit.md#board-audit) for the other capabilities of the existing Spaces.

- [x] Identity, descriptor, registration and artwork use the existing Space IDs. Process retention is not applicable because the work owns no running processes after a Space is disabled.
- [x] The existing workspace, strips, text edges, docks, menus, shortcuts, status and empty states handle the cached and refreshed views. The Sources & model view uses the shared Search controls. New components and gallery entries are not applicable because this change reuses those controls.
- [x] Existing settings and service connections still control the Spaces. Search controls retention, size and whether each source is stored. No experimental flag is needed for the integration.
- [x] The Framework board store persists fetched records. Retained tracker details can appear while their existing background reads refresh. Actions uses live rows in the Space and retains fetched content for Search. Issues and Decisions keep service-backed toolbar search. Existing preferences, reload and polling behaviour continue to govern the views.
- [x] Each Space declares `SEARCHABLE`, a credential-scoped store and native indexed-result navigation. Shortcut, item search and recent-item handling use the existing Space integration. New cross-board relationships are not applicable because the records carry no new relationship contract.
- [x] The [tool inventory](../../spaces-audit.md#tools) lists the read actions. Tracker reads require `ToolHost::App`. Tracker writes use the hosted MCP. Actions workflow mutations are in the Space, and this change adds only reads.
- [x] New implicit chat context, notifications, badges and inter-Space contracts are not applicable because this change adds indexed reads. Shared search state is owned by the Framework store.
- [x] The existing Space guides document the cache and tools. Cached citations use `SearchNavigation` and native targets. The integration adds no credential or content logging.
- [x] Fixture tests cover retained records, account fences, API toolbar queries, the tool catalogue and global Search refresh. Before and after evidence is attached to the pull request.
