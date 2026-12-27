# The day a decision was answered

A decision now shows the day it was answered as its date.

The API keeps `decidedOn` as the date given when the decision was logged, and
an answer doesn't change it. A decision proposed on 1 December and answered on
27 December therefore said "Decided 1 December", while its Outcome showed the
answer's own date.

- **An answered decision** shows the day of its answer in its header, its
  Properties, the log and search. Changing the answer moves the date, as it
  does in the Outcome.
- **A decision logged once already decided** keeps the date it was given.
- **An open proposal** still says when it was proposed.

The API works the date out as `answeredAt` and stores nothing new. See
[Decisions](../../../../subspace-api/README.md#decisions). It is on decisions,
the log's items and search hits, because the last two carry no answer time.
Without it, from an API that doesn't send it, the date is `decidedOn` as
before.

A decision's reference card keeps the date it was proposed, because the card
says who proposed it and never who decided.

The captures are from mock mode in Chromium at 1280 px, before above after:

- a decision proposed on 30 November and answered on 1 December, in
  [dark](evidence/card-page-dark.png) and
  [light](evidence/card-page-light.png)
- the rejected decisions in the log, in [dark](evidence/card-log-dark.png)
  and [light](evidence/card-log-light.png)
