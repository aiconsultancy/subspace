# Issues

Requirement coverage: REQ-06. The shared core can read grouped issue pages,
details and comments with a device signer. `IssuesClient` takes the API's
HTTPS origin, the optional private root fingerprint, the signer, certificate
and token audience, so the app keeps nothing from the pairing invite. Setup
fails with an `IssuesSetupError` naming the invalid part. The client uses a
verified direct route only; SOCKS5 is refused for now. Use the Swift
cancellation wrappers, not the generated async methods directly.
`CoreIssueGroup` and `CoreIssuePage` carry the server cursor; detail carries
the Markdown description and comments. A revoked-device error is distinct
from an unreachable service, and is reported only for an API problem document;
any other refusal, such as a proxy's, asks for sign-in.

The screen's `IssuesService` adapter, project and assignee catalogue, writes
and live updates are **not implemented yet**. Conflict handling must retain
unsent user text.
