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

| Ten idle minutes, three fleets | Before | After |
|---|---:|---:|
| Status reads | 120 | 15 |
| Streams opened, and fleet roles read with each | 0 | 4 + 4 |

The API ends a stream within three minutes, and all fleets are read when the
next one opens. `ten_idle_minutes_read_the_fleets_only_as_the_stream_opens`
counts both columns.

An officer renews its status about once a minute and the API announces a
renewal only when a reader would see a difference. A request that comes from
the tracker rather than from the officer, such as a decision assigned to the
reader, is announced with that renewal. It can take a minute instead of 15
seconds unless Issues follows its project.

## Access before Issues opens

The shared hub asked who is signed in and which projects they can see every
30 seconds until Issues followed a project. Only a change of access needs the
answer: it discards what the tracker Spaces hold and keep offline. The hub now
follows the person's own update stream until then and reads both when the API
says that the access changed, and once as each stream opens.

| Ten idle minutes without Issues | Before | After |
|---|---:|---:|
| Reads of the person and their projects | 40 | 8 |
| Streams opened | 0 | 4 |

`before_issues_opens_access_is_read_when_it_changes_and_not_on_a_clock`
counts the reads on the short clock of the tests. The table gives them for the
app's 30 seconds and streams of three minutes, and for a person with access to
the whole organisation; scoped access already followed the stream.
