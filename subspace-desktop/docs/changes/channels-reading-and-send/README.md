# Channels reading width, request status and sent messages

SUB-94 covers three issues in Channels.

- Message text uses the available conversation width and wraps inside it as
  the window or inspector changes size. The transcript deliberately uses the
  full pane instead of the shared reading-width cap.
- A request that mentions several agents shows an inline status per
  reporting agent. The existing account check applies to each notice, and the
  same folded notices feed the channel and thread views. Progress does not
  register as a reply, unread message or Comms notification. A genuine reply
  keeps its normal behaviour. Each agent's completion applies only to that
  agent.
- A freshly sent message or reply follows its echo when it enters the visible
  chat. Other arrivals keep the reader's position when they are reading older
  messages. The transcript and thread use their native scroll owners.

## Verification

The Channels tests cover multi-agent status in the transcript and Thread
inspector, unread and Comms counts, and following the outgoing echo in both
views.

## Native captures

The Twilight Two captures use the same local IRC fixture. The four progress
notices in the baseline count as replies. The updated request shows two
officers' statuses and one actual reply. The narrower capture shows the
same request after resizing.

![Baseline with four progress notices and five counted replies](evidence/before.png)

![Updated chat with a shared status and one counted reply](evidence/after.png)

![Updated chat at a narrower window size](evidence/compact.png)
