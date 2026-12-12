# Fleet universe wording

Back to the [change records](../README.md). Follows
[Fleet universe](../fleet-universe/README.md).

## Intent

The Settings › Appearance › Fleet universe choice (Space, Movies or Business)
changed the role names and Fleet Console scenes, but many labels across the
desktop still said fleet, ship, crew, officer or Starbase. Carry the chosen
universe's words through the whole app, so a Movies or Business fleet reads
the same everywhere. Keep each noun in one table, in Rust and in Fleet
Console, rather than in every label.

## Spec

- Each universe names a fleet, a ship, its crew and its home channel:

  | | Space | Movies | Business |
  | --- | --- | --- | --- |
  | Fleet | fleet | production | engineering group |
  | Ship | ship | set | team |
  | Crew | crew member, crew | runner, runners | engineer, engineers |
  | Home | Starbase | Studio | Office |

  The Rust table is `FleetUniverse::fleet`, `ship`, `crew` and `starbase` in
  the Framework's `dashboard::avatar::universe` (`Nouns` constants `SPACE`,
  `MOVIES` and `BUSINESS`). Fleet Console's table is the `SPACE`, `MOVIES` and `BUSINESS` constants in
  `web-spaces/fleet-console/src/universe.js`.
- The words follow the universe in Channels (navigator rows and activity,
  ship and crew inspector, `/ask`, tracker suggestions, the captain
  notifications switch, issue tile ranks), the Framework crew meter, the
  OpenCode toolbar and pairing menu, AgentsView, Settings › Fleets (its title
  and icon too), initiative settings, Projects › Fleet checkout and Fleet
  Console's forms, panels, alerts and notifications.
- A fleet takes the universe's icon wherever the Stargate VM is picked: a
  ship in Space, a film in Movies, a briefcase in Business.
- "Officer" and "fleet agent" read as plain "agent" where no role is known.
- Decisions' **Made by**, the compact issue tile and the crew detail header
  show the maker's or member's role mark with the shared avatar. Crew have a
  mark in Movies and Business; in Space they read as people, as before.
- A count of one names one member: *1 of 1 runner busy*.
- Channel search finds a fleet's own channels by the title the navigator
  shows, such as `studio`, as well as by their IRC names.
- Fleet Console's Settings note names the fleet and its Settings page in
  the universe's words, read each time Settings opens. A Settings field
  source can read app state for this (`with_app_field_source`).
- Business Fleet Console's heading has no accent stripe.
- Saving a new universe updates the Settings sidebar and the Channels
  navigator without a restart.
- Product names stay: Fleet Console, Fleet API, Stargate, OpenCode.

## Delivery

Each word function is pure and tested in all three universes: the
Framework's universe, crew ring and meter tests, the Channels row, inspector,
`/ask`, tracker, editor and tile tests, the web Space's `fleet_words` tests,
the Fleets settings and initiative settings word tests, Projects' checkout
words and Decisions' and Issues' maker mark tests. Fleet Console's node
suite covers its word helpers, connection, alert, fleet form and the
stripe-free Business heading.

Captures use `make capture` with the Twilight Two theme, the fictional
fixture fleet (`CAPTURE_FLEET=1 CAPTURE_FLEET_API=1`), the local Ergo
server from `scripts/irc-test-server.sh` for Channels and a fictional
`fleet-sites.json` for OpenCode. Before images are from an `origin/main`
build. Each card's source captures sit beside it.

![Channels in the Movies universe](evidence/channels-movies-review.png)
![Channels in the Business universe](evidence/channels-business-review.png)
![Settings › Productions in the Movies universe](evidence/fleets-movies-review.png)
![Settings › Engineering groups in the Business universe](evidence/fleets-business-review.png)
![OpenCode names the set](evidence/opencode-movies-review.png)
![OpenCode names the team](evidence/opencode-business-review.png)
![Business Fleet Console without the heading stripe](evidence/console-business-review.png)

Fleet Console's Movies overview already used the universe's words, so its
before and after match; its changed forms, alerts and notifications are
covered by the node suite.

## Tasks

- [x] Central noun tables in Rust and Fleet Console.
- [x] Channels, Framework meter and Settings note.
- [x] OpenCode, AgentsView, web Spaces descriptions and GitHub diff.
- [x] Settings › Fleets, initiative settings and Projects checkout.
- [x] Fleet Console forms, panels and alerts; Business heading stripe.
- [x] Role marks on Made by, the compact tile and the crew header.
- [x] Captures and review cards.
- [x] Review fixes: channel search by shown title, the Fleet Console
  Settings note, singular counts, the diff header after a universe save,
  the remaining "fleet" labels and the Fleet API token doc.
