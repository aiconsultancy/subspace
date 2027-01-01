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
| Status reads | 120 | 6 |
| Streams opened | 0 | 4 |
| Fleet roles read | 0 | 1 |
| Calls that count the requests | 0 | 3 |

The API ends a stream within three minutes. All fleets are read when the next
one opens only if something may have been missed
([Streams that resume](#streams-that-resume)).
`idle_out_of_sight_the_fleets_are_read_only_when_something_may_be_missed`
counts both columns. With Channels in front each fleet is also read at least
every two minutes.

An officer renews its status about once a minute and the API announces a
renewal only when a reader would see a difference. A request that comes from
the tracker rather than from the officer, such as a decision assigned to the
reader, is announced with that renewal. It can take a minute instead of 15
seconds unless Issues follows its project, and up to three minutes, when the
next stream opens, if the officer has stopped. A stream that resumes has the
requests of all fleets counted in one call (`GET /api/v1/me/channel-request-counts`),
and only a fleet that shows another number is read.

## Access before Issues opens

The shared hub asked who is signed in and which projects they can see every
30 seconds until Issues followed a project. Only a change of access needs the
answer: it discards what the tracker Spaces hold and keep offline. The hub now
follows the person's own update stream until then and reads both when the API
says that the access changed, and as a stream opens that does not resume. The
same stream tells the Inbox of new notifications, which reads its counts again
then.

| Ten idle minutes without Issues | Before | After |
|---|---:|---:|
| Reads of the person and their projects | 40 | 2 |
| Streams opened | 0 | 4 |

`before_issues_opens_access_is_read_when_it_changes_and_not_on_a_clock`
counts the reads on the short clock of the tests. The table gives them for the
app's 30 seconds and streams of three minutes, and for a person with access to
the whole organisation; scoped access already followed the stream.

The API tells such a person that a project was added (`directoryChanged`), and
the projects are read then.

## Streams that resume

The API ends each stream after three minutes, and every new one made the hub
read the access, the list and the open issue again, and Channels every fleet.
The API now gives each event an ID and says whether a stream that sends the last
one missed anything. The rules are in [Live updates](../../issues.md#live-updates).

Issues also told the other Spaces to ask again whenever anything in it changed,
even the word for the connection. Channels read every fleet each time, once as
the stream dropped and once as it was back. They are now told of what they can
ask about.

| Requests of Issues, and of Channels with three fleets and out of sight | Before | After |
|---|---:|---:|
| With an issue open: one renewal, or one broken connection | 18 | 3 |
| With an issue open: ten idle minutes | 54 | 9 |
| With an issue open: an idle hour | 342 | 108 |
| of these, statuses of a fleet | 171 | 18 |
| With an issue open: the list of another project, which the stream then follows too | 18 | 20 |
| Without an open issue: one renewal | 15 | 2 |
| An issue of the followed project opened | 5 to 8 | 2 |

Both ran in one process against one server that counted, from when the app had
settled. An hour has 19 renewals. Every fifth reads everything
(`an_hour_of_streams_reads_everything_three_times_more`), here 20 requests. The
other renewals count the person's issues and the requests in all fleets, and
read the detail of the open issue, whichever it is. An issue that is read whole
takes three requests in the fixture, a real one six to nine.
`tests/live/resume.rs` counts every request of the hub for a renewal of each
kind and checks that the other Spaces are not told.

The whole app was also run on the API itself, with two fleets, behind a proxy
that logged every request and ended all streams together. Each Space was in
front for at least one renewal at which no stream was the fifth in a row.
Besides the streams these were all requests of it:

| In front | Requests |
|---|---|
| Channels, before Issues has opened | the requests in all fleets |
| Issues, with a tracker open that has documents, evidence, a decision, a relation and sub-issues elsewhere | that, the person's issues and the detail of the issue |
| Inbox, a decision, a document, and Channels again | the requests in all fleets and the person's issues |

In between, clocks that were there before read the Inbox counts every three
minutes, with the rows while it shows, the fleets of a Channels view in front
every two, and the address of the fleets' server every five.

## Pull requests on screen

The PRs Space tells the others after each read from GitHub: of a list, by default
every ten minutes in the background, and of the pull request on screen, every 25
seconds. Channels read every fleet each time. The API makes its statuses from what
it reads on GitHub itself, and announces what changes in them, so a read by the
desktop changes none. Channels now only asks again for the details of the pull
requests that it mentions.

| Ten minutes with a pull request on screen, three fleets, Channels out of sight | Before | After |
|---|---:|---:|
| Status reads for it | 72 | 0 |

`ten_minutes_with_a_pull_request_on_screen_read_no_fleet_for_it` counts them.
Where nothing is announced, the clock of 15 seconds stays. A change of the GitHub
account still has every fleet read.

A merge or an approval takes its request off the status with the officer's next
renewal, as in [Channel statuses](#channel-statuses), and a merge at once if
Issues follows the project of its issue. With the pull request on screen this
was 25 seconds at most once the API knew of it.

## What the server offers

Every read of a document first asked `GET /api/v1/me` which features the server
has, to choose between its routes. That answer is the same for every person and
changes with the server. All clients of a sign-in now share it
(`clients/subspace-api/src/features.rs`) while an update stream is open, since
only a stream tells of a change. It is asked for again when a stream opens that
does not resume, when access changes and after a 401 or 403. An answer that one
of these overtakes on its way is not used.

The calls for cards below also rest on it, and nothing else does. Who is signed
in, whose draft this is and what somebody may see is asked each time, as before, and a document write asks again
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

## References

Each issue and decision that a transcript mentions was read as a whole record.
They now come as cards from `POST /api/v1/resolve`, one call for all that a
frame shows, and one for all that an open thread reads again every 30 seconds.
A card has everything that the label and the hover card show, so hovering reads
nothing. The preview of a document shows the start of its text and is still read
from the document.

| A transcript with 20 references | Before | After |
|---|---:|---:|
| Issues | 20 | 1 |
| Decisions | 20 | 1 |

`the_references_of_one_request_take_one_call` and
`all_decisions_of_a_frame_take_one_call_and_hovering_none` count them.

An API without `referenceCards` among its features is read as before, and so is
one that cannot tell its features for the moment. So is a reference that gets no
card that the desktop can read, and every one when the call itself is not found,
as from a server of an earlier build.

## Decision questions

A captain's question was read every 20 seconds for as long as it was open, up to
12 in each conversation. All open questions of all conversations now share one
clock (`decision_questions/clock.rs`) and one call for their cards. Only one
whose card has another version or status is read in full, as is one that could
not be read before, or whose answer could not be confirmed.

| Ten minutes, 12 open questions | Before | After |
|---|---:|---:|
| Decisions read | 372 | 12 |
| Calls for cards | 0 | 30 |
| Reads of who is signed in | 12 | 1 |

`ten_minutes_take_one_small_call_for_each_turn_of_the_clock` counts them, and
one more read of `GET /api/v1/me` for the features, which all calls share until
a stream opens that does not resume. Without a stream, each call asks for them
first.

A version says nothing of an archived project, of a document to approve that
the person may no longer see or of a captain's new IRC account. Each open
question is therefore read in full every 15 minutes as well. Until then its card
can offer an answer that the API refuses.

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
