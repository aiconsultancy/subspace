# Delivery

The same versioned decision write is used from Channels and Decisions. The IRC
client keeps the captain's decision reference from the live message or history.
The card reads the proposal with the signed-in account and verifies the
recorder against the IRC account.

The API client, Decisions Space, Channels Space and IRC client test suites
passed. These captures use the native macOS capture build in Twilight Two,
the local Subspace API fixture and a loopback IRC server. The before build is
from the same base as the feature branch. Both builds used the same fixture.

- [Channels before](evidence/before-channels.png)
- [Channels with a decision question](evidence/after-channels.png)
- [Channels after the answer window expires](evidence/after-channels-expired.png)
- [Decisions before](evidence/before-decisions.png)
- [Decisions with the recommendation and alternatives](evidence/after-decisions.png)
- [Confirming an alternative](evidence/after-decisions-confirm.png)
- [Channels after confirming an alternative](evidence/irc-choice-recorded.png)
