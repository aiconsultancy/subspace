# Notification Inbox

The web Inbox reads the signed-in person's notifications with the existing
API. The rail shows the total unread count. The Inbox keeps the read status,
sender, type and importance filters in the address. **Mark matching as read**
uses the same filters as the list and includes matching unread rows on other
pages.

The list and count refresh after writes, issue or decision updates, and
reconnection. While you are on another page, the rail count uses that page's
live project updates and refreshes once a minute while the tab is visible.
A failed background refresh keeps the last results visible.
When access changes, the app discards its cached inbox results and reads
again. Opening a notification reads the current issue or decision identifier.
It focuses the linked comment when it is available in the discussion,
including replies inside decision threads.

| Example                           | Mock review card                       |
| --------------------------------- | -------------------------------------- |
| The unread list and count         | [Dark theme](evidence/card-dark.png)   |
| The filtered All view             | [Light theme](evidence/card-light.png) |
| An agent-filtered list on a phone | [Phone](evidence/card-phone.png)       |
