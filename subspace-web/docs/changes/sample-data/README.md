# Sample data that tells one story

The sample data had thin records that did not agree with each other: issues
without text, few approvals, and hardly any evidence. It now tells one story
about a fictional team, with a good example of everything a tracker page can
show. The public demo, mock mode and the tests all use it.

- **A new project, Customer portal (`WEB`),** has a full board,
  cycles, milestones, documents, evidence, and the failures that Stargate filed
  from production.
- **Every kind of approval:** any one of two people, all of three, one named
  person, changes asked for and answered by the next revision, and questions
  answered in Slack and in IRC.
- **Evidence with pictures.** The product screenshots are drawn from HTML
  pages in `scripts/mock-pictures/`, so they can be changed and drawn again.
- **Mock mode answers as the API does** in four more places: the parent
  filter of issues, an initiative's fleet, a fleet's recent activity, and the
  issues released when a project's cycles change.
- **Tests keep the story true.** They fail when a text names a record that
  does not exist, when a decision is not dated on the day it was logged, when
  the API would refuse an answer, when a tracker is in a state its sub-issues
  don't give it, and when a kind of example is lost.
- **Production is unchanged.** `check:dist` also looks for the pictures'
  bytes, so none of them can reach the production build.

[Sample data](../../sample-data.md) has the story, a table of which record
shows what, and how to add to it.

The records are new, so the cards show only the result: the board, evidence
and an approval, in both themes.
