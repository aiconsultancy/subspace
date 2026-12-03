# Stable Projects refresh

## Intent

Keep Projects readable while the directory, overview and documents update in
the background.

## Spec and delivery

The navigator, overview and inspector keep showing their last valid data for
the current account and initiative during a refresh. Directory reads share
one in-flight request. An unchanged response preserves the existing state
and a changed response updates the visible record in place. The overview
keeps usable data through temporary service failures. An access refusal
expires the affected data. Cached data stays subject to the search store's
account and scope checks.

The repository's [desktop refresh rule](../../../../AGENTS.md#background-refreshes-in-the-desktop-app)
applies this behaviour to future changes across the app.

## Tasks and evidence

- [x] Keep the navigator, overview and inspector visible during refresh.
- [x] Verify unchanged and changed data, a temporary failure and an access refusal in a headless test.
- [x] Compare the macOS fixtures in Twilight Two.
  [Before](evidence/overview-before.png) · [After](evidence/overview-after.png)

## Board checklist

| Area | Projects |
| --- | --- |
| Identity and registration | The existing descriptor, entry points and lifetime apply. |
| Layout and UI | The same shell, focus, selected project and scroll handles stay in place during refresh. |
| Settings and configuration | The existing account, scope and caching preferences apply. |
| Data caching and refresh | Cached directory and detail records keep their read permits. Writes still require a live project record. |
| Search | The existing index, route and access rules apply. |
| Agents, MCP, CLI and chat context | Not applicable because the change concerns Projects rendering and reads. |
| Notifications and attention | Not applicable because refreshes use the existing status and controls. |
| Help and docs | The app-wide rule lives in the repository guidance. |
| Board communication | The existing navigation contracts apply. |
| Links, logging and diagnostics | The existing project links and request handling apply. |
| Testing and evidence | GPUI tests verify the populated overview and inspector during refresh. Both screenshots use the same fictional fixture. |
