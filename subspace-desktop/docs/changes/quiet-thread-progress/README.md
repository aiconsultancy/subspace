# Quiet thread progress

A request sent on behalf of another person can start with
`On behalf of Name (Model):` or `[on behalf of Name]`. Resolve the
addressees in the remaining request using the usual rules. The name
and model in that prefix confer no trust.

Only a recognised progress notice with a reply reference to a held
request and the matching server account can update its status.
The same rule applies to history. These notices add no replies,
unread counts or notifications. Ordinary replies, questions,
failure messages and untrusted notices remain visible.

A `reply` notice with `+stargate/result=delayed` shows **Reply delayed**
until the reply arrives and the agent sends its completion notice.
A `completed` notice can also carry `+stargate/result=no-output`.
This shows **No output**. The result tag alone cannot end a request,
and it cannot change a failure into a completion.

The Thread inspector starts with one line showing the agent and the
latest step. Hover for the four most recent steps. Click the line or
use **Space** or **Enter** to toggle the full timeline, including the
existing control for loading missing history. Changing to another
thread starts with its steps collapsed.

## Checks

- Test attributed requests with matching, absent and incorrect accounts.
- Check live highlights, history, completion without output, untagged
  notices, failures and ordinary replies.
- Open the status line by mouse. Collapse and expand it by keyboard.
- Use the loopback Ergo server with
  `scripts/irc-history-fixture.py --thread --attributed` and the
  Twilight Two theme for the captures.

## Screenshots

The first two cards compare the same local fixture before and after the
change. The final card shows the new control before and after clicking it.

![The thread has three replies after five progress notices fold into status](evidence/card-thread.png)

![Channel counts for a finished request and one still running](evidence/card-channel.png)

[Original thread](evidence/before.png) · [Collapsed status](evidence/after.png)

![Recent steps on hover and the timeline after clicking](evidence/card-steps.png)

[Preview](evidence/hover.png) · [Expanded timeline](evidence/expanded.png)
