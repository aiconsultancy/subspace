# Show all assigned fleets

Settings › Fleets and the built-in Fleet Console read the effective fleet
assignments from the signed-in member's initiatives. This includes fleets
inherited from a parent initiative. Desktop reads missing fleet records
through the current account and lists each resolved fleet once. An older API
that returns only the primary fleet still works. The primary fleet continues
to set the initiative's default Channels and Fleet Console context.

The client regression covers a fleet shared by two initiatives, an inherited
assignment, and an older membership response. The fleet directory regression
covers an explicitly empty effective assignment.

With the same fixture, [before](evidence/before.png) shows only Aurora.
[After](evidence/after.png) shows both fleets, with the existing connection
status for each. Only Aurora has a fixture token.

The two-fleet fixture supplies an isolated capture of Fleet Console.

```sh
CAPTURE_THEME='Twilight Two' CAPTURE_SHARED_FLEETS=1 CAPTURE_FLEET_API=1 \
  CAPTURE_CONFIG='{"webBoards":{"fleet-console":{}}}' \
  CAPTURE_STATE='{"app.dashboard":"fleet-console"}' \
  make capture OUT=/tmp/assigned-fleets STEPS='resize:1440,900;wait:9500;shot:fleets'
```
