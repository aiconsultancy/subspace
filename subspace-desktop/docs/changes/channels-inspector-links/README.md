# Open records from the Channels inspector

## Intent

Open the work listed under **In play here** without finding its original
message in the channel.

## Spec

- The whole row is a button that can be activated by mouse or keyboard.
- Keyboard focus scrolls its row into view in a short inspector.
- Issues open in Issues. Pull requests open in PRs or in the browser
  when PRs is switched off.
- Opening a record in the app keeps the ship channel as its Back destination.
  The request uses the issue identifier or the canonical pull request key,
  so a missing preview does not prevent opening it.

## Delivery

The Ship tab uses GPUI Kit's ghost Button for each row. Channels uses the same
navigation functions and Framework contracts as its message references. The
Ship inspector and issue editor share the Framework's focus-reveal helper.

## Tasks

- Verify click and keyboard navigation, including the destinations, the
  originating channel and focus visibility in a short viewport.
- Capture the original rows and the interactive rows in Twilight Two with
  fixture data.

## Evidence

[Before](evidence/before.png), [after with a pull request row hovered](evidence/after.png),
[the opened issue](evidence/opened-issue.png) and
[the opened pull request](evidence/opened-pr.png).
The captures use the same fictional ship channel at 1440 × 900 in Twilight Two.
