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


## Shared status and send attribution

SUB-95 uses the existing status marker and scroll owners. A shared request
updates each active member to **Stale** after five quiet minutes. A one-shot
timer wakes on the next deadline and repaints both views. The member's next
trusted update replaces **Stale**, while completed, queued and awaiting-answer
members keep their labels.

The client follows its label-confirmed echo, or its locally generated echo
when the server does not echo. A message from another client signed into the
same account still appears in the conversation and leaves a scrolled-back
reader in place. An unlabelled server echo has no authoritative way to identify
the connection on a multiclient network, so it does not force the tail.

The Channels tests advance the GPUI clock with no IRC traffic and check both
views, then apply new progress. They also check an unlabelled own message in
both views and the labelled confirmation of an already held row. The IRC
client tests cover standalone and multiline server echoes and local writes.
The same transcript marker, Thread inspector, registration and contracts
continue to apply.

Both native Twilight Two captures show the same fictional shared request
after five quiet minutes. The first officer is stale in the updated build
and the second stays Done.

![Before, the quiet officer stays on Using a tool and the other is Done](evidence/shared-before.png)

![After, the quiet officer reads Stale and the other stays Done](evidence/shared-after.png)
