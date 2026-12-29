# Chat in the public demo

The public demo now has the fleets' chat. Before, its channels had statuses and
no messages: the demo took the fleets off their IRC servers, because nothing in
it answered a WebSocket.

- **The chat server is in the page.** `src/mocks/in-page-chat.ts` answers the
  app's WebSockets with the server that mock mode uses, through the
  interceptor that MSW uses there. `@mswjs/interceptors` was installed with
  MSW, at the same version; the app's own build does not contain it.
- **Read-only.** The server refuses a message, and the page shows why beside
  its text. The app does not wait for the answer to a reaction, so a toast says
  why. How far a visitor has read lasts until they reload the page.
- **Every ship has messages and a status.** They name issues, decisions,
  documents and pull requests, which show as tiles, and link a project's
  latest update. An update has no key, so it is linked by its page's address.
- **Anvil has completed a tracker.** `WEB-28` and its three issues are done,
  with evidence and merged pull requests. Moss says so in `#example-anvil` and in
  the status. A test fails when a captain says that a tracker is completed and
  it is not.

Compass keeps a status that is overdue. No ship is without a status any more:
the unit tests set that state themselves.

## Evidence

The captures come from the demo build and its sample data, in Chromium. Those
from before are of the demo built from `main`.

| Screen                          | Twilight Two                                        | Subspace Channel Light                               |
| ------------------------------- | --------------------------------------------------- | ---------------------------------------------------- |
| Anvil's messages, 1280 px       | [Card](evidence/card-anvil-messages-dark.png)       | [Card](evidence/card-anvil-messages-light.png)       |
| Anvil's status, 1280 px         | [Card](evidence/card-anvil-status-dark.png)         | [Card](evidence/card-anvil-status-light.png)         |
| Anvil's messages, 390 px        | [Card](evidence/card-anvil-messages-phone-dark.png) | [Card](evidence/card-anvil-messages-phone-light.png) |
| A message that the demo refuses | [Card](evidence/card-refused-phone-dark.png)        | [Card](evidence/card-refused-phone-light.png)        |
