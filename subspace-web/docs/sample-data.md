# Sample data

Subspace has one set of sample data, so a reader meets the same people,
projects and decisions wherever they look. It lives in
[`src/mocks/fixtures/`](../src/mocks/fixtures/), and the web app's mock mode,
its tests and [the public demo](../README.md#the-public-demo) use it. The
desktop app's captures show it with
[`CAPTURE_SAMPLE_DATA=1`](../../subspace-desktop/docs/capture.md#sample-data).

The iOS app cannot use it yet. Its captures show fixtures of the app's own, so
take the names, keys and text of a new one from here, and bring an older one
into line when you change its screen.

## The story

Marsh is a fictional team. It is 17:45 UTC on 3 December 2026, and you are Ada
Kim, an administrator, who still has to sign off a release.

| Project                | What it is                                                                                          | What it is good for                                                                   |
| ---------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `WEB`, Customer portal | Customers see invoices, change their plan and follow their usage. Its files are in `fixtures/web/`. | Captures. It has a full board, evidence with pictures, and an approval of every kind. |
| `PLAT`, Platform API   | The API behind it.                                                                                  | Most unit and browser tests.                                                          |
| `MOB`, Mobile app      | The phone app, in another initiative.                                                               | Access: a viewer cannot see it.                                                       |
| `LEG`, Legacy importer | Finished work.                                                                                      | An archived project.                                                                  |

The Example fleet does much of the work: rear admiral Rowan, and captains
Perseus, Moss, Juno and Sable. Perseus has the ship Beacon, and builds most of
`WEB` with Lynx. Moss has Anvil, which releases it. The Training fleet, with
Hazel and Finch, works on `MOB`. Every ship has a status from its captain, in
`fixtures/channels.ts`, and messages, in `fixtures/chat.ts` and
`fixtures/chat-ships.ts`. Unit tests start with empty channels.

## Which record to show

| To show                                                       | Open                                              |
| ------------------------------------------------------------- | ------------------------------------------------- |
| An approval that any one of two people can give               | `D-00021-WEB`                                     |
| An approval by everyone, waiting for the signed-in person     | `D-00023-WEB`                                     |
| An approval that everyone gave                                | `D-00018-WEB`                                     |
| Changes asked for, with notes, and the revision that followed | `D-00020-WEB`, `WEB-DOC-1`                        |
| An approval by one named person                               | `D-00022-WEB`                                     |
| A question answered in Slack, and one in IRC                  | `D-00019-WEB`, `D-00017-WEB`                      |
| An issue with several open decisions                          | `WEB-3`                                           |
| Evidence by a person and by an agent, with pictures           | `WEB-2`                                           |
| Ready-made code reviews, and one in the project’s own words   | `WEB`, in its settings                            |
| Documents of a project and an initiative linked to an issue   | `WEB-19`                                          |
| A document that another project and several issues use        | **Customer portal brief** in `WEB`                |
| Finished work without evidence                                | `WEB-13`, `PLAT-8`, `MOB-7`                       |
| Failures that Stargate filed from production                  | `WEB-25`, with `WEB-26`, `WEB-27`                 |
| A document that an initiative holds, in no project            | `/documents/00000000-0000-4000-8000-000000000905` |
| Documents nested to the deepest level                         | "Billing questions" in `WEB`                      |
| Comments on a document: on passages, resolved, on lost text   | **Customer portal brief** in `WEB`                |
| A shared draft awaiting the administrator’s review            | **Mobile release plan** in `MOB`                  |
| Templates of a project and the organisation, one archived     | New document and the settings of `WEB`            |
| A template whose document type is retired                     | **Handover to another team**, of the organisation |
| Favourite documents in the main menu                          | Signed in as an administrator                     |
| A favourite that the person can no longer read                | Signed in as a viewer                             |
| A deleted comment with a reply                                | "How billing fits together" in `WEB`              |
| Chat with a request that is done, reactions and issue tiles   | `#example-starbase`                               |
| Chat with a request in progress, a thread, code and old pages | `#example-beacon`                                 |
| Chat that is read to the end                                  | `#example-command`                                |
| A captain who says that everything on a tracker is completed  | `#example-anvil`, and the status of Anvil         |
| A tracker with everything on it done, and evidence            | `WEB-28`                                          |
| Chat that links a project update                              | `#example-starbase`, `#training-starbase`         |
| A status that is overdue                                      | Compass                                           |

## Adding to it

When a feature or a picture needs something the data lacks, add it here in the
same pull request, so that the demo shows the feature too. Don't make up data
for one picture.

- **Give good examples.** Show each state the feature can have, with text that
  a real team might write. Prefer `WEB`: many tests count the records in `PLAT`
  and `MOB`.
- **Keep the story true.** A key, a date or a number in one text must agree
  with the record it is about.
- **Keep it fictional.** No real names, hosts, companies, models or customer
  data. People use `@example.test` addresses.
- **Dates are fixed**, and the app shows some of them relative to now. In mock
  mode the page's clock starts at the time above and runs on. Unit tests run at
  the real time unless they set another.
- **Pictures.** The product screenshots in `src/mocks/assets/` are drawn from
  the HTML pages in `scripts/mock-pictures/`. To change one, edit its page and
  draw it again. Keep a picture under 80 KB.

  ```sh
  node scripts/mock-pictures/make.ts invoices-after   # or no name, for all
  ```

  It uses Playwright's Chromium; `CHROMIUM_PATH` names another one. It also
  writes `sizes.json`, which the fixtures declare to the app.

`dataset-chat.test.ts`, `dataset-decisions.test.ts`, `dataset-issues.test.ts`
and `dataset-projects.test.ts` in `src/mocks/fixtures/` fail when a state in the
table above is lost, when a ship has no messages or status, when one names an
issue or a decision before it was created, or says that a tracker is completed
and it is not, when a decision is not dated on the day it was logged,
when the API would refuse an answer from the person who gave it, or when a text
names an issue, decision, document, revision or pull request that does not
exist.

The desktop's captures add what this data does not hold: the diffs and checks
of pull requests, and the crew's work on the Example fleet. In
`#example-beacon` they play a conversation of their own, not the one in
`fixtures/chat.ts`. They name people, captains, channels, issues, decisions and
pull requests from here. The web app's `mise run check` does not compare them.
The push hook does, when you change `src/mocks/` or
`scripts/serve-mock-api.ts`, with `python3 -I scripts/test-sample-data.py` in
`subspace-desktop/`. When it fails, bring the desktop's fixtures into line. The
test compares keys, names and the fields of pull requests, not what a line says
about a record, so read the lines about it too.
