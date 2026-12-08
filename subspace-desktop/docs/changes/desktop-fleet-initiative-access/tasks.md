# Tasks

- [x] Add separate fleet and initiative choices to the Channels navigator.
- [x] Preserve initiative autojoin and independently remember the fleet.
- [x] Add versioned initiative and project membership editing in Projects.
- [x] Use the desktop direct project access delivered in PR #215.
- [x] Seed first-run repository favourites with the API's linked repositories.
- [x] Fix the comment-image cleanup race and stale attachment removal notice.
- [x] Split attachment and parent-picker routes out of the API fixture.
- [x] Exercise the shipping authentication hook against the loopback fixture.
- [ ] Verify fleet switching on the new signed app across live Headscale coordinators.

## Board checklist

- [x] Channels and Projects keep their registered IDs, artwork and process lifecycle. The changes use their existing workspace shells, navigator, inspector and status bar switches.
- [x] Channels uses the shared menu and overflow actions for the selectors. Projects uses shared toolbar, palette, dialog, input and feedback components. Both respect the existing text edge, toolbar and narrow layout. No new shared component or gallery entry is required.
- [x] Fleet preferences use the verified account and organisation scope. Project rosters load off the UI thread, and writes use a verified account and roster version. The dialog keeps the result of a pending write and offers a reload after a failure.
- [x] Existing connection settings, secret handling, background refresh, search, agent tools, chat context, notifications and board contracts apply. The changes introduce no new integration in those areas.
- [x] The Channels and Projects help guides describe the controls. Headless checks and fixture captures cover the navigator and membership changes.
