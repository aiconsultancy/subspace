# The day a decision was answered

Decisions and Issues show the day a decision was answered as its date.

The Subspace API keeps `decidedOn` as the date given when the decision was
logged, and an answer doesn't change it. A proposal answered weeks later
therefore said it was decided on the day it was proposed, beside an
**Accepted** time with the real date.

- **An answered proposal** shows the day of its answer, in the viewer's time
  zone, on its page, in the list and on its issues. Changing the answer moves
  the date.
- **A decision logged once already decided** keeps the date it was given.
- **An open proposal** in Decisions still says when it was proposed.

The day comes from `answeredAt`, which the API works out and sends with list
items and details. Without it, the date is `decidedOn` as before. That is so
for NETT, an older Subspace API, and
[some older answers](../../../../subspace-api/README.md#decisions). `DecisionListItem::decision_day` holds the rule, so both
Spaces share it. The web app has
[the same change](../../../../subspace-web/docs/changes/decision-answer-dates/README.md).

## Delivery

Tests cover the client's rule and the words both Spaces show, for an answered
decision and for one logged afterwards. The capture fixture sends `answeredAt`
as the API does.

The captures are fixture data in Twilight Two at 1440 × 900 on Linux. Before is
an `origin/main` build.

- [A decision's page](evidence/card-decision.png), from
  [before](evidence/decision-before.png) and
  [after](evidence/decision-after.png)
- [The decisions on an issue](evidence/card-issue.png), from
  [before](evidence/issue-before.png) and [after](evidence/issue-after.png)
- [A decision logged once already decided](evidence/logged-after.png), which
  keeps its date

```sh
CAPTURE_THEME="Twilight Two" \
CAPTURE_STATE='{"app.dashboard":"decisions","app.window":"[40,40,1440,900]"}' \
make capture OUT=dist/capture \
  STEPS='wait:6000;link:decisions,subspace-decision:D-00002-SUB;wait:3000;shot:decision;link:decisions,subspace-decision:D-00001-SUB;wait:3000;shot:logged;link:decisions,subspace-decision:D-00002-SUB;wait:3000;click:1276,542;wait:4000;scroll:700,600,-3000;wait:1000;click:992,372;wait:2000;shot:issue'
```
