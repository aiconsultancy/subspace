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

The API works the time of the answer out from what it already stores, and
sends it as `answeredAt` on decisions, the log's items and search hits. The
last two carried no answer time. Without it, the date is `decidedOn` as before.
That is so for an API that doesn't send it, and for
[some older answers](../../../../subspace-api/README.md#decisions).

A decision's reference card keeps the date it was proposed, because the card
says who proposed it and never who decided.

The captures are from mock mode in Chromium at 1280 px, before above after:

- a decision proposed on 30 November and answered on 1 December, in
  [dark](evidence/card-page-dark.png) and
  [light](evidence/card-page-light.png)
- the rejected decisions in the log, in [dark](evidence/card-log-dark.png)
  and [light](evidence/card-log-light.png)
