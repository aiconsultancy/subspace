# Retry decision assignee lookups

A directory failure used to look like a short or empty list. The Decisions
filter now warns when names may be missing. It keeps names from successful
lookups and any selected assignee, even when that person's name is unavailable.

Choose **Retry assignees** to reload only the failed lookups. When the list
loads, focus returns from the retry button to the assignee filter. The address,
decision rows and counts stay in place.

## Mock examples

Open a decision list as the viewer with Platform API and Rui Barros selected.
Fail the first users request with the mock parameter `fail=422:/api/v1/users`.
The selected filter still shows one proposal. After a successful retry,
**Selected assignee** changes to **Rui Barros** and the warning disappears.

- [Dark comparison](evidence/card-dark.png)
- [Light comparison](evidence/card-light.png)
