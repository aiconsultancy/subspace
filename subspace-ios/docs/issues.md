# Issues

Requirement coverage: REQ-06. The shared core can read grouped issue pages,
details and comments with a device signer. `IssuesClient` takes the pairing
link's origin and trust pin, certificate, token audience and signer; use the
Swift cancellation wrappers, not the generated async methods directly.
`CoreIssueGroup` and `CoreIssuePage` carry the server cursor; detail carries
the Markdown description and comments. A revoked-device error is distinct
from an unreachable service.

The screen's `IssuesService` adapter, project and assignee catalogue, writes
and live updates are **not implemented yet**. Conflict handling must retain
unsent user text.
