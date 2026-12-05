# Initiative daily updates

## Intent

Give each initiative a dated briefing when its projects have recorded work.

## Specification

The signed Rear Admiral of any fleet assigned to the initiative can request
publication. The API builds one shared briefing from the initiative's direct
projects, including issue and decision activity and synced pull-request
observations. It checks repository associations again during publication.
Quiet initiatives have no briefing. Subsequent requests return the saved
briefing and its original author. Discovery and new publication requests
before the reporting cutoff return 503 so the scheduler can retry the same window.

Initiative readers can choose a date or page through older briefings.
See [initiative daily updates](../../../README.md#initiative-daily-updates)
for the REST contract.

## Delivery

The API migrations add the briefing feed and a history of pull-request
observations. Observations retain the title and state recorded in the
reporting window. There is no UI change.

## Tasks

- [x] Apply initiative visibility and signed fleet ownership to the feed.
- [x] Select activity from projects and their linked repositories.
- [x] Verify quiet windows, same-date retries and historical PR evidence against PostgreSQL.
