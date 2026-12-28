# Messages in Channels

**Messages** in a channel shows and sends the fleet's chat in the browser. The
browser connects to the fleet's own IRC server with a password that the API
issues for each connection and that works for ten minutes. The password and
the messages stay in memory, and end with the session.

- Messages show their pull request, issue and decision keys as tiles, with
  reactions, the progress of a request, and the replies in its thread.
- Older messages load as you scroll up. The view stays at the newest message
  while you are there, and otherwise offers **Jump to newest**.
- A line marks the first message that came while you were away, in another tab
  or without a connection. When some of those did not load, a notice above the
  list says so and offers to try again.
- A message goes to everyone in the channel. Start it with an officer's name to
  ask that officer; `@` suggests the names.
- A message that did not arrive stays above the box, to send again, edit or
  dismiss. When the connection was lost, the notice says that it may have
  arrived, and goes by itself once the message shows in the channel.
- **Channel details** shows who is in the channel, or the open thread.
- **Comms** also lists the messages that mention you or reply to you, and marks
  them all as read on request. A reply opens its thread at that reply. What you
  have read is kept by the server, so the counts agree with the desktop app.
- The arrow keys go from message to message, and Tab to what is in one. A
  screen reader hears what others write in the open channel or thread.
- The fleet's IRC server decides how long messages stay. It does not tell
  clients, so the page names no limit.
- Whoever may not message a fleet's officers reads along: there is no box and
  no reaction to press.

Not in the browser yet: attachments, commands, search, several channels side by
side, and direct messages between people. The desktop app has them.

## Turn it on for a fleet

A fleet without a web chat address shows "Messages open in the desktop app".
To add one:

1. Put an HTTPS proxy in front of the IRC server's WebSocket port, `8097`. It
   passes on WebSocket upgrades and the `Origin` header, and leaves a quiet
   connection open for more than a minute. People's browsers must be able to
   reach it: the desktop app's own private network does not carry a browser.
2. Set `IRC_WS_ORIGIN` on the IRC server to the web app's address, such as
   `https://subspace.example.com`. The server refuses every other page.
3. Set `irc.advertise.websocketUrl` in the fleet's installer file to the
   proxy's address, such as `wss://chat.example.com`, and run the installer.

The API then allows the address in the web app's security policy within a
minute. A page that is already open needs a reload.

## Evidence

All captures come from mock mode with sample data. Nothing scrolls sideways at
any of these widths.

| Screen                         | Twilight Two                                                                              | Subspace Channel Light                                                                      |
| ------------------------------ | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| A channel's messages, 1440 px  | [Card](evidence/card-messages-1440-dark.png) · [Capture](evidence/messages-1440-dark.png) | [Card](evidence/card-messages-1440-light.png) · [Capture](evidence/messages-1440-light.png) |
| 820 px                         | [Card](evidence/card-messages-820-dark.png) · [Capture](evidence/messages-820-dark.png)   | [Card](evidence/card-messages-820-light.png) · [Capture](evidence/messages-820-light.png)   |
| 390 px                         | [Card](evidence/card-messages-390-dark.png) · [Capture](evidence/messages-390-dark.png)   | [Card](evidence/card-messages-390-light.png) · [Capture](evidence/messages-390-light.png)   |
| 320 px                         | [Card](evidence/card-messages-320-dark.png) · [Capture](evidence/messages-320-dark.png)   | [Card](evidence/card-messages-320-light.png) · [Capture](evidence/messages-320-light.png)   |
| A thread, 1440 px              | [Card](evidence/card-thread-1440-dark.png) · [Capture](evidence/thread-1440-dark.png)     | [Card](evidence/card-thread-1440-light.png) · [Capture](evidence/thread-1440-light.png)     |
| 820 px                         | [Card](evidence/card-thread-820-dark.png) · [Capture](evidence/thread-820-dark.png)       | [Card](evidence/card-thread-820-light.png) · [Capture](evidence/thread-820-light.png)       |
| 390 px                         | [Card](evidence/card-thread-390-dark.png) · [Capture](evidence/thread-390-dark.png)       | [Card](evidence/card-thread-390-light.png) · [Capture](evidence/thread-390-light.png)       |
| Who is in the channel, 1440 px | [Card](evidence/card-people-1440-dark.png) · [Capture](evidence/people-1440-dark.png)     | [Card](evidence/card-people-1440-light.png) · [Capture](evidence/people-1440-light.png)     |
| Comms, 1440 px                 | [Card](evidence/card-comms-1440-dark.png) · [Capture](evidence/comms-1440-dark.png)       | [Card](evidence/card-comms-1440-light.png) · [Capture](evidence/comms-1440-light.png)       |
| 390 px                         | [Card](evidence/card-comms-390-dark.png) · [Capture](evidence/comms-390-dark.png)         | [Card](evidence/card-comms-390-light.png) · [Capture](evidence/comms-390-light.png)         |
