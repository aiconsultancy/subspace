---
from: delivery.md
requirements: [REQ-02]
---

# Task 01: Open OfficerCode without an initiative

- [x] Populate the Fleet picker from the profile. Omit it when only one fleet has routes.
- [x] Rebind the scoped WebView when the fleet or officer changes.
- [x] Exercise the picker and independent initiative selection in macOS tests.
- [x] Capture the standalone layouts using the isolated app and fictional routes.

## Board checklist

This extends the existing OfficerCode Space. Its
[original board checklist](../officer-code/README.md#board-checklist) covers
unchanged integrations.

| Area | Outcome |
| --- | --- |
| Identity and registration | Same `officer-code` ID, title, icon and profile-gated registration. The description no longer mentions initiatives. No owned process to retain when disabled. |
| Layout and controls | Existing workspace pane and text edge. The shared anchored Fleet menu sits beside the Officer menu, with a checked current fleet. There are no navigator or inspector docks, list hooks, new keybindings or custom components. Existing status, loading, retry and sign-in behaviour remains. The command palette offers fleet and officer selection, and the shell dismisses both menus through the existing modal hook. |
| Settings and credentials | Existing private profile and paired grant. No new settings, flags, persisted secrets or UI state containing credentials. |
| Choices and refresh | The Space retains each fleet's officer choice while open. No restart persistence or framework data store for OpenCode content. The existing origin-scoped session renews in the background. |
| Search, agent tools and chat | Not applicable to this selection change. Session search stays in OpenCode. No Subspace search index, linked records, tools, cloud tasks or chat context. |
| Notifications and quit | Not applicable. Selection starts no background process and raises no notification. |
| Help and contracts | The existing Web Space help describes both pickers and is linked from the docs index. No new contracts, and OfficerCode does not read or write another Space's selected initiative or fleet. |
| Links and diagnostics | No new external navigation or logging. The private profile remains the configuration source. |
| Testing and screenshots | The [specification](spec.md#desktop-verification-for-req-02) links the native captures and records the coverage and the outstanding live smoke test. |
