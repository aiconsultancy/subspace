# Fleet universe

Back to the [change records](../README.md).

## Intent

Let a fleet use Space, Movies or Business. Movies presents a film production
with a director, actors and runners. Business presents an engineering
organisation with a head of engineering, tech leads and engineers.

## Spec

- **Settings › Appearance › Fleet universe** applies on Save across the desktop.
  Space is the default. Movies uses film role marks and language in Channels
  and decision attribution, and a production slate and film-strip transitions
  in Fleet Console. Business shows teams and engineers with role marks and
  a reusable horizontal panel slide. Reduced motion uses a short dissolve.
- New interactive installs ask for the universe. In Movies, setup suggests
  a director and four actors and gives new runner slots numbered names by
  model family, unique within the fleet. Business suggests engineering leads
  and numbers engineer slots by model family. Existing slots keep their identities.
- `--universe space|movies|business` selects the installer choice in unattended setup.
  The host installer copies the choice to the desktop profile. A saved
  Appearance preference overrides that starting value.
- All three presentations use the same fleet, roster, channel and API contracts.

## Delivery

The installer and Fleet Console fixtures cover the universe choices, numbered
runner and engineer names, existing identities, role copy, navigation and reduced motion. The
Settings test covers the installer default, draft and Save behaviour, and
reloading a saved choice.

The captures use the Twilight Two theme and a fictional fleet from the
isolated macOS fixture.

![Appearance before the universe control](evidence/before-appearance.png)
![Appearance with Movies selected](evidence/movies-appearance.png)
![Appearance with Business selected](evidence/business-appearance.png)
![Appearance with Space selected](evidence/space-appearance.png)

![Fleet Console before the universe control](evidence/before-space-console.png)
![Movie production slate with director and actor marks](evidence/movies-production.png)
![Business Console with an engineering group and tech leads](evidence/business-engineering.png)

![Fleet Console switched to Space after saving](evidence/switch-space.png)

![Studio with the production's sets in Channels](evidence/channels-studio.png)
![Set inspector with the actor and runner roster in Channels](evidence/channels-set.png)

The browser exercise opened a production, selected an actor on the slate,
opened a runner's work and returned to the set with Escape. Console tests
also exercise the film roll and reduced-motion dissolve.

The installer setup and policy suites, Console fixtures and Rust quality
checks cover these changes. The affected Framework crates' package file
lists include the new settings code and director-chair icon.

## Tasks

- [x] Add the desktop preference and use it in native fleet views.
- [x] Show production and engineering views in Fleet Console and animate navigation.
- [x] Ask for the universe and generate runner names during setup.

### Board checklist for Fleet Console

| Checklist item | Implementation or applicability |
| --- | --- |
| Identity, registration, artwork and retention | The existing Fleet Console registration, artwork and lifecycle still apply. The mode changes the title displayed inside the board. |
| Workspace, text edge, strips and top navigator | The board uses the existing Web Space shell. Only the map and its content change. The map is a custom layout for spatial navigation. |
| Docks, design guide and components | The existing inspector and dock controls host the updated copy. The captures use the existing shell zones and strips. Settings uses the shared select, and native role marks use the shared avatar. The Console draws film-set artwork within its existing canvas renderer. |
| Status, toolbar, palette, keys, menus and quit warnings | Existing board actions and key bindings apply in all three universes. There are no new menus, dialogs or processes. |
| Empty, loading and error states | All three universes share the board's loading, connection error and retry flows. |
| Settings, service connection, secret keys and feature flags | The host saves the mode in Appearance preferences. Service settings and access to secrets use the existing Web Space bridge. No experimental configuration is required. |
| Stored choices, cache and refresh | The host loads the saved choice on restart and passes it through the theme snapshot. The existing cache and refresh paths load the same fleet data. |
| Search, recent items, index and references | Not applicable because the presentation creates no searchable item types or cross-board references. Existing navigation continues to use fleet identifiers. |
| Agent tools, cloud tasks, MCP and CLI | Not applicable because this board change adds no agent-facing actions or task types. The installer flag is documented in `INSTALL.md`. |
| Chat context | The existing board context remains bounded to the selection and uses the same identifiers in all three universes. |
| Notifications and badges | All three universes use the existing notification and badge paths. |
| Help and documentation | The [Settings guide](../../subspace/settings.md) explains the preference. The board remains listed in the [desktop documentation](../../README.md). |
| Contracts and Framework state | The board follows the host's Appearance snapshot. Existing board and data contracts apply, and no board reads another board's preferences. |
| Links, logs and diagnostics | Not applicable because the change introduces no link targets, diagnostic configuration or board writes. |
| Tests and screenshots | Console tests cover the universes, navigation and motion. The capture evidence above shows their layouts and role marks in the shell. |
