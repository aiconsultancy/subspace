# Fewer requests from an idle desktop

Back to the [change records](../README.md).

## Intent

The desktop asked the API the same questions on a clock although the API
announces when an answer changes. Read when told, keep a clock only where
nothing tells, and show the same as before.

## Channel statuses

Channels read the statuses of every fleet every 15 seconds for as long as the
app ran. It now follows the person's own update stream and reads a fleet when
it is announced. The rules are in the
[reader contract](../channel-status/README.md#reader-contract).

`Pace` (`spaces/irc/src/hub/briefings/pace.rs`) decides which fleets are due
and starts no timer, so its tests let ten minutes pass at once. The stream
says in its `ready` event whether it announces statuses. An older API does
not, or refuses a stream without a project, and keeps the 15 second clock.

| Ten idle minutes, three fleets, Channels out of sight | Before | After |
|---|---:|---:|
| Status reads | 120 | 15 |
| Streams opened, and fleet roles read with each | 0 | 4 + 4 |

The API ends a stream within three minutes, and all fleets are read when the
next one opens.
`ten_idle_minutes_out_of_sight_read_the_fleets_only_as_the_stream_opens`
counts both columns. With Channels in front each fleet is also read at least
every two minutes.

An officer renews its status about once a minute and the API announces a
renewal only when a reader would see a difference. A request that comes from
the tracker rather than from the officer, such as a decision assigned to the
reader, is announced with that renewal. It can take a minute instead of 15
seconds unless Issues follows its project, and up to three minutes, when the
next stream opens, if the officer has stopped.

## Access before Issues opens

The shared hub asked who is signed in and which projects they can see every
30 seconds until Issues followed a project. Only a change of access needs the
answer: it discards what the tracker Spaces hold and keep offline. The hub now
follows the person's own update stream until then and reads both when the API
says that the access changed, and once as each stream opens. The same stream
tells the Inbox of new notifications, which reads its counts again then and as
the stream opens.

| Ten idle minutes without Issues | Before | After |
|---|---:|---:|
| Reads of the person and their projects | 40 | 8 |
| Streams opened | 0 | 4 |

`before_issues_opens_access_is_read_when_it_changes_and_not_on_a_clock`
counts the reads on the short clock of the tests. The table gives them for the
app's 30 seconds and streams of three minutes, and for a person with access to
the whole organisation; scoped access already followed the stream.

The API does not say that a project was added for such a person. While Issues
was never opened, it can take three minutes instead of 30 seconds to appear.

## What the server offers

Every read of a document first asked `GET /api/v1/me` which features the server
has, to choose between its routes. That answer is the same for every person and
changes with the server. All clients of a sign-in now share it
(`clients/subspace-api/src/features.rs`) while an update stream is open, since
only a stream tells of a change. It is asked for again when a stream opens or
ends, when access changes and after a 401 or 403. An answer that one of these
overtakes on its way is not used.

Nothing else rests on it. Who is signed in, whose draft this is and what
somebody may see is asked each time, as before, and a document write asks again
before it is sent. Each write of a draft follows a read of that draft, which
finds an ended sign-in or a lost service as well.

| Requests for the person | Before | After |
|---|---:|---:|
| Opening a project's document | 12 | 3 |

`opening_a_document_asks_once_for_the_servers_features` counts them: one for
the features and two to find out who is signed in. At start-up, those who need
to know the person still ask for themselves.

## Inbox rows

The Inbox read the whole issue or decision behind every listed row, mostly for
the identifier that the row shows. The API has since sent it with each
notification. The rest of the record fills the inspector and the row menu's
Follow or Unfollow. It is now read for the focused row and its neighbours, so
that `j` and `k` find it there, and for another row when the pointer reaches
it. An older API does not send identifiers, and there every record is still
read. A menu that opens before the record is there offers **Follow or unfollow**,
which reads it first.

| Opening the Inbox, 25 rows about different issues | Before | After |
|---|---:|---:|
| Records read | 25 | 3 |

`rows_that_carry_their_identifiers_read_a_record_only_when_it_is_needed`
counts them for ten rows.

## Labels of references

Each issue mentioned in a transcript, and each decision, was read as a whole
record for its label. Labels now come from `POST /api/v1/resolve`, one call for
all that a frame shows, when `referenceCards` is in the features of
`GET /api/v1/me`. An older API is read as before, and so is a reference that
gets no card from it in the middle of an upgrade. An open thread, which asks
again every 30 seconds for all that it mentions, takes one call as well.

| A transcript with 20 references | Before | After |
|---|---:|---:|
| Issues | 20 | 1 |
| Decisions | 20 | 1 |

`twenty_references_take_one_call_and_the_one_looked_at_a_read_of_its_own` and
`all_decisions_on_screen_take_one_call` count them.

These show more than a card carries and keep a read of their own:

- An issue's hover card shows its priority, due date and pull requests, and its
  assignee's rank. The issue is read when the pointer reaches the reference,
  half a second before the card is due, or as the keyboard does. The card then
  keeps those facts for as long as the label still says the same.
- `/ready` and `/assign` check the Ready for agents flag and the assignee's ID.
  The issue is read once the command names it.
- The preview of a document shows the start of its text.

Such an issue is asked for with `Resolve::in_full` in the `issues` contract. A
label that says less is marked `IssueSummary::partial`. An issue that was only
mentioned enters the local search index with its title and summary, without its
description.

## Decision questions

A question from a captain was read every 20 seconds for as long as it was open,
up to 12 in each conversation. The hub now follows one update stream for the
projects of all open questions (`decision_questions/changes.rs`). A question is
read when the stream announces it, when access changes, as a stream opens, when
its time for an answer in chat runs out, and when the person comes back to the
conversation after more than 20 seconds.

| Ten minutes, 12 open questions | Before | After |
|---|---:|---:|
| Questions read | 372 | 60 |
| Reads of who is signed in | 12 | 1 |
| Streams opened | 0 | 4 |

`ten_minutes_read_the_open_questions_only_as_a_stream_opens` counts them. 48 of
the 60 are the reads after each of the four streams opened.

The clock of 20 seconds stays where nothing tells of a change: for an API
without `referenceCards`, which may be older than the announcements, for a
project that is archived, after a read that failed, and while the stream is down
or refused. A stream that was refused is asked for again after five minutes.

## Screenshots

The menu of a row whose issue has not been read yet. Before, every listed issue
had been read by then.

![Before, the menu of WEB-4 says Unfollow WEB-4; after, it says Follow or unfollow WEB-4](evidence/menu-review.png)

[Before](evidence/menu-before.png) · [After](evidence/menu-after.png), both
with the shared sample data in Twilight Two at 1440 × 900.

Two smaller changes have no picture. Moving fast with `j` and `k` can show the
inspector's loading line until the record is there. For a person without any
project, the status bar says **Live**, or **Polling every 30 s** with an older
API, where it stayed at **Connecting…**. Neither the sample data nor the
capture fixture has such a person.
