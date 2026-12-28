# Captures with the shared sample data

Back to the [change records](../README.md).

## Intent

Desktop screenshots showed the Subspace API fixture's own people and
projects, while the web app and the public demo show the shared
[sample data](../../../../subspace-web/docs/sample-data.md). The owner wants
one set, so a reader meets the same names wherever they look.

## Spec

- `make capture CAPTURE_SAMPLE_DATA=1` serves the web app's mock API on
  loopback in place of the Subspace API fixture. Issues, Projects, Documents
  and Decisions then show the shared data, signed in as Ada Kim.
- With it, the GitHub fixture serves the open pull requests of
  `marsh/portal` and `marsh/tracker`, as `ada` sees them, and
  `CAPTURE_FLEET_API=1` serves the Example fleet, held still: the simulation
  would open pull requests that the data does not have. The sample data lists
  that fixture's address as the fleet's Fleet API.
- Each fixture tells one `Story`: `scripts/fleet_story.py` and
  `scripts/github_story.py` say what it holds. The aurora fleet's data moves
  unchanged from the server to `scripts/fleet_aurora_data.py`.
- Options that only change the Subspace API fixture, and those that belong to
  the aurora fleet, are refused with it, by name and before the build. So is a
  checkout without the packages of `subspace-web/`. mise fetches that
  project's Node when it is missing.
- `irc-history-fixture.py --sample-data` plays the data's Channels
  conversation, with its threads, reactions and Status, to a loopback server.
  An option that this conversation has nothing for is refused. The fixture now
  waits up to a minute for a server that is still starting.
- The aurora conversation moves to a module of its own, beside the new one.
  Both are a `Conversation` (`scripts/irc_conversation.py`), and aurora's data
  is unchanged.
- Without the option, a capture is as before. The app does not change.

This came in two pull requests: Channels, Projects, Documents and Issues
first, then Fleet Console and pull requests.

[Desktop capture](../../capture.md#sample-data) has the commands.

## Delivery

Checked on macOS, with its Bash 3.2, through `make capture` and so with the
terminal in the build:

- `scripts/test-capture.sh` covers the refusals, and a start with a stand-in
  for the web app's server: its options, the address, account, repositories
  and fleet the app gets, and that it stops. It passed under Bash 3.2 and 5.3.
- `scripts/test-sample-data.py` starts the real server and compares the fleet,
  the pull requests and the conversation with the web app's data. Without the
  packages of `subspace-web/` it skips that part.
- The project's checks ran in the pre-push hook.
- An Issues capture without the option, taken with the old scripts and with
  the new ones from the same build, gave the same PNG, byte for byte.
- The lines, threads, channels and roles of the aurora conversation compared
  equal before and after the move.
- Each picture below was read for names or data that are not the sample's.

Before is the Subspace API fixture and after is the sample data, in Twilight
Two at 1440 by 900.

![Projects, before and after](evidence/projects-review.png)
![Issues, before and after](evidence/issues-review.png)
![Documents, before and after](evidence/documents-review.png)

The old fixture has no equivalent of the Channels picture.

![Beacon's channel with the sample conversation](evidence/channels-review.png)

[An open document](evidence/document-after.png) is a capture on its own.

For Fleet Console, both captures also have `CAPTURE_FLEET_API=1`. The card is
cropped to the map; the [before](evidence/fleet-before.png) and
[after](evidence/fleet-after.png) captures show the whole window.

![Fleet Console, before and after](evidence/fleet-review.png)
![Pull requests, before and after](evidence/prs-review.png)
![Lynx's checkout in PRs](evidence/crew-review.png)

## Tasks

- [x] Serve the sample data to a capture, and refuse what cannot apply to it.
- [x] Play the sample conversation in Channels.
- [x] Tests, docs and captures.
- [x] Fleet Console and pull requests.
