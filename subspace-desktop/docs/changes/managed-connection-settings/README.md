# Account-managed connection settings

## Intent

Keep connection settings focused when the product already assigns IRC networks
and fleet connections through the user's account.

## Spec

Set `account_connections_only` to `true` in the
[build configuration](../../build-your-own.md#the-build-configuration-file).
The flag is optional and applies to Subspace API builds.

- Channels shows account networks first when the API offers them. Open
  **Manual network settings** to manage saved networks, or choose **Use
  account sign-in** there to switch a saved connection.
- Fleets shows each assigned fleet's address and status, and offers token
  management behind **Manage Fleet token**.
- Saved networks and tokens stay on disk. Saved tokens can still connect
  API-assigned fleets.

## Delivery

The product configuration selects the connection settings mode at launch.

## Evidence

These macOS captures use the Twilight Two theme and fictional fixture data.
The fixture has a saved IRC network and a saved Fleet API token. Its API
supplies the IRC identity. The saved token keeps the assigned fleet reachable.

| Settings page | Default build | Account-managed build |
| --- | --- | --- |
| Channels | [Saved and assigned networks](evidence/channels-before.png) | [Assigned networks and preferences](evidence/channels-after.png) |
| Fleets | [Manual token controls](evidence/fleets-before.png) | [Assigned fleet and connection status](evidence/fleets-after.png) |

The [Fleets recovery state](evidence/fleets-recovery.png) offers access to the
token controls when a fleet connection needs attention.

## Tasks

- [x] Add the build configuration option.
- [x] Show the assigned connections and tuck manual setup behind a control.
- [x] Cover the settings controls and the build configuration in tests.
