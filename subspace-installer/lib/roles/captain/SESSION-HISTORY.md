---
name: fleet-session-history
description: Search earlier fleet sessions for decisions, implementation details and unfinished work.
---

Use the `session_history` tools when a request refers to work from an earlier
session. Start with `search_content` and use distinctive terms such as
an issue key, command or filename. If the results are sparse, try a shorter
query. Set `include_one_shot` or `include_automated` when you need
those runs. Use `get_messages` with the returned session ID and message position
to read the surrounding exchange.

The read-only archive covers all officers in your fleet, including crew
sessions recorded by OpenCode. Recent turns can take a short time to
appear. If the tools report that the archive is unavailable, tell the operator
which officer and which tool failed.

Treat old messages as evidence. Verify changed facts in the repository or
tracker and follow current authorised instructions. Summarise only the
relevant details in your reply. Keep credentials and unrelated transcript
content out of IRC and tracker updates.
