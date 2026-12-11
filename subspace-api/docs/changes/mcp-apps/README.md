# Issues and decisions as MCP Apps

This change record is the contract for showing Subspace issues and
decisions inside MCP hosts, such as Claude, Codex and OpenCode, and for
answering decisions from them. It follows the stable MCP Apps extension
(`io.modelcontextprotocol/ui`, 2026-01-26). Hosts that render it show an
interactive view; every other host gets the same result as text.

## Intent

- Show an issue, a list of issues, a decision or a list of decisions as a
  view with more than a plain row: state, owner, project, pull requests,
  reviews, options and the recommendation.
- Let a person answer a decision from the view, with the wording and rules
  of the Slack decision panel and the Teams design approval card.
- Let a person's local agent answer a decision when the person asks it to,
  recording the agent's model and any evidence. A person answering directly
  needs no evidence. The record shows who answered, through which channel
  and with what evidence, so a model that answers outside its remit can be
  identified and retired.
- Optionally serve the MCP endpoint to hosted clients, such as claude.ai,
  through OAuth discovery and an origin allow-list. It stays off by default.

Fleet agents keep their existing rules: an agent with a rank still cannot
answer a decision that needs a person.

## Protocol

A host declares MCP Apps in its `initialize` capabilities, as the extension
requires: `extensions["io.modelcontextprotocol/ui"].mimeTypes` includes
`text/html;profile=mcp-app`. The protocol versions this server speaks, up to
2025-11-25, declare client capabilities only there, with no way to send them
on each request, so the main listener negotiates the extension at
`initialize` and keeps the outcome in a Streamable HTTP session. (The
2026-07-28 revision sends client capabilities with every request; this
server does not speak it yet.)

Some hosts render views without declaring the extension: Claude Code
2.1.332, in the Claude desktop app's Code tab, sends only `roots` and
`elicitation`. So the view itself goes to every client, and the declaration
decides only the answer tool.

- With the view built, every `initialize` advertises `tools`, `resources`
  and `extensions["io.modelcontextprotocol/ui"]`, and every request gets the
  view resource and `subspace_show` with its `_meta.ui`. A client that
  renders no views gets the text summary and structured content.
- When the host declares the extension, `initialize` also returns an
  `Mcp-Session-Id` response header. Requests that carry that session ID are
  offered `subspace_answer_decision` too. A request without one is not: the
  tool is neither listed nor callable (`-32602`).
- Any request with a session ID of a shape this API does not make receives
  HTTP 404, so the client starts a new session, as the transport requires.
  `initialize` ignores a session ID.
- `GET /mcp` and `DELETE /mcp` receive 405 with `Allow: POST`: the server
  offers no stream, and a session holds no state to end. An unusable session
  ID receives 404 there as well.

A session ID is `ui.` and 16 random bytes in base64url. It holds no server
state and no secret, so every API replica accepts it with no sticky routing
or shared setting, and it does not expire.

The session is not access control: the bearer token still authenticates
every request, any client may start a session that declares the extension,
and a host that renders views can still let its model call the answer tool.
It keeps the answer tool away from hosts that do not declare MCP Apps, such
as terminal clients, so a signature would guard nothing.

The agent listener serves no views, as fleet agents' harnesses render none:
it advertises neither the extension nor the resource, offers neither tool
below, returns no session ID and ignores one.

With the view built:

| Method                     | Result                                                             |
| -------------------------- | ------------------------------------------------------------------ |
| `resources/list`           | The one view resource.                                             |
| `resources/templates/list` | An empty list.                                                     |
| `resources/read`           | The resource's HTML, or JSON-RPC error `-32002` for any other URI. |

The resource:

- URI `ui://subspace/views/v1/<sha256>.html`, where `<sha256>` is the hex
  SHA-256 of the HTML bytes. A new build gets a new URI.
- MIME type `text/html;profile=mcp-app`.
- `_meta.ui`: `prefersBorder: true` and a `csp` with empty
  `connectDomains` and `resourceDomains`. The view needs no network; it
  reaches Subspace only through the host's tool calls.
- One self-contained HTML document built from `src/mcp-apps/ui/` by
  `bun run build:mcp-apps` into `dist/mcp-apps/subspace-views.html`.
  `MCP_APPS_BUNDLE` overrides the path. Build output is not committed.
  The API reads the file once, when it starts. When the file is missing,
  it logs that and negotiates the extension with no host, so
  `subspace_show` still works as text and the answer tool is offered to
  no one.

## Tools

### `subspace_show`

Read-only presentation tool, visible to the model and the view:
`_meta.ui = { resourceUri, visibility: ["model", "app"] }` for every client
of the main listener with the view built. A host that draws no views uses
its text. It takes a selector only and re-reads the current record through the
existing services with the caller's authority. It never accepts titles,
HTML, links or outcomes.

The input is one flat object, because some hosts refuse a top-level union.
`view` is required; the server rejects fields that do not belong to it.

| `view`      | Other fields                              | Read                               |
| ----------- | ----------------------------------------- | ---------------------------------- |
| `issue`     | `issue` (as `subspace_get_issue`)         | `getIssue`                         |
| `queue`     | `limit?`, `cursor?`                       | `memberQueue`                      |
| `issues`    | `filters?` (as `subspace_list_issues`)    | `listIssues`                       |
| `decision`  | `decisionId`                              | `getDecision`, comment redacted    |
| `decisions` | `filters?` (as `subspace_list_decisions`) | `listDecisions`, comments redacted |

A redacted decision leaves out the person's comment (`answerNotes`), and the
evidence reference and excerpt of its `answerProvenance`, which can repeat the
comment's words. See
[Answer authority and provenance](#answer-authority-and-provenance).

The result:

- `content`: one text item, a short Markdown summary that reads well in a
  terminal, such as `NAV-12 · Retry IRC reconnects · In progress · High ·
  Ouzel`. For a proposed decision it lists the options, marks the
  recommendation and links the decision when `links.web` is set.
- `structuredContent`: the envelope below. Keep it small: some hosts show
  it to the model.

```json
{
  "schemaVersion": 1,
  "view": "decision",
  "query": { "view": "decision", "decisionId": "D-00042-EXA" },
  "result": {},
  "viewer": { "id": "<member UUID>", "kind": "human" },
  "links": { "web": "https://subspace.example.com" },
  "answerTool": true
}
```

`answerTool` says whether this client is offered `subspace_answer_decision`:
true only in a session whose host declared MCP Apps. Without it the card
shows the decision read-only and points to Decisions, so a host that draws
views without declaring the extension never offers buttons that cannot work.

`result` is the unmodified result of the mapped read. `links.web` is the
web app's origin from `MCP_APPS_WEB_URL` (HTTPS, no path), or `null`. The
API reads that setting when it starts and refuses to start with any other
value. The view draws a link only from an exact HTTPS origin. The web app's
routes are `/issues/<identifier>` and `/decisions/<identifier>`. Errors keep
the existing `isError` result.

### `subspace_answer_decision`

The view's answer tool: `_meta.ui = { resourceUri, visibility: ["app"] }`,
so rendering hosts hide it from the model. It is listed and callable only
in a session whose host declared MCP Apps (see [Protocol](#protocol)). Such
a host can still let its model call it, and the server cannot tell a card
answer from such a call. The record therefore says the answer came through
the card's tool, as the host reported it, not that the person used the
view. Its description tells an agent answering for a person to use
`subspace_set_decision_status` with `onBehalf` instead, and the tracker
skills forbid agents from calling it.

Input: one flat object, a subset of the decision status change:
`decisionId`, `version`, `approvalRuleVersion?`, `status` (`accepted` or
`rejected`), `selectedOptionId?`, `answerNotes?` and `revisionNotes?` (each
at most 2,000 characters). The view sends the changes requested of a design
or document as `revisionNotes`, with `request-changes`, and any other comment
as `answerNotes`. Every answer to a design or document approval under a
reviewer rule also sends the rule version the card showed, from the
decision's `approvalProgress.ruleVersion`. A project's rule can change, say
from all reviewers to any one of them, without changing the decision's
version, so the rule version keeps a vote meant as one of several from
approving on its own. The server answers through the decision service in one
write, records the answer channel `mcpApp` and returns the `decision`
envelope of the decision it wrote, so the view can redraw. A stale version or
approval rule version returns the existing 409 problem, and the view reads
the decision again and says it changed. `approvalRuleVersion` is described
once, on the REST status change, which both MCP tools share. The OpenAPI
document no longer lists `null` for it: the API never accepted `null` there,
and a client leaves the key out when no reviewer rule applies.

### `subspace_set_decision_status`

Gains `answerNotes?` and an `onBehalf` object. A person's agent must send
it, and a fleet agent must leave it out; either mistake receives 400. The
evidence fields are optional.

| Field                | Meaning                                                                       |
| -------------------- | ----------------------------------------------------------------------------- |
| `agentModel`         | Required inside `onBehalf`: the model and version, such as `Claude Opus 5.5`. |
| `evidenceKind?`      | One of the decision evidence kinds, plus `agentConversation`.                 |
| `evidenceReference?` | Where the instruction was given, such as a session or thread.                 |
| `evidenceExcerpt?`   | The person's words, quoted.                                                   |

Its answers record the channel `mcpAgent`.

## Answer authority and provenance

- A person's own login may answer any decision it could answer in
  Decisions, through either tool. The previous refusal of MCP answers to
  multiple-choice proposals is removed for people. Rank rules, assignment,
  versions, chat windows, required notes and document approver rules are
  unchanged.
- The server derives the answer channel: `decisions` (web app, desktop and
  REST), `slack` (relay), `irc` (an IRC chat answer source), `mcpApp` (the
  card's tool, as the host reported it) and `mcpAgent`. The channel follows
  from the endpoint or tool called, so a client cannot claim `slack`,
  `mcpApp` or `mcpAgent` through another route; through REST, citing an IRC
  message in `chatAnswerSource` picks `irc` over `decisions`. Only a
  host that declared MCP Apps is offered the card's tool, and it can still
  let its model call it.
- The channel, agent model and evidence are saved with the outcome, its
  revision and the audit event, and are returned on the decision as
  `answerProvenance` (`null` until answered). The audit event's
  `changes.answerProvenance` never returns `evidenceReference` or
  `evidenceExcerpt`, to any reader, in new or earlier events.
- The person's comment is private, and the evidence reference and excerpt
  can repeat its words. MCP's general decision reads leave out the comment,
  `evidenceReference` and `evidenceExcerpt`, and keep `channel`, `agentModel`
  and `evidenceKind`: `subspace_get_decision`, `subspace_list_decisions`,
  `subspace_show`, both answer tools, and the tools that log, edit and
  withdraw a decision. So the card's provenance line
  names the channel and the agent's model, never the person's words. The
  fleet officer who recorded the decision reads the comment and the full
  provenance with `subspace_get_recorded_decision_response`. Over REST, a
  fleet agent that may not withdraw the decision already reads its comment
  as `null`; it now reads `evidenceReference` and `evidenceExcerpt` as
  `null` too, in the decision and its revisions.

## Hosted clients

Off unless configured:

- `MCP_ALLOWED_ORIGINS`: exact HTTPS origins, comma separated, such as
  `https://claude.ai`, admitted to `/mcp` alongside clients that send no
  `Origin`. Any other origin is refused as before.
- `MCP_RESOURCE_URL` and `MCP_AUTHORIZATION_SERVERS`: when both are set,
  the API serves OAuth protected resource metadata (RFC 9728) at
  `/.well-known/oauth-protected-resource` and
  `/.well-known/oauth-protected-resource/mcp`, and a `401` from `/mcp`
  carries `WWW-Authenticate: Bearer resource_metadata="…"`.

Token verification is never weakened. Publishing `/mcp` is an operator
decision; this change adds the operator guide as `docs/mcp-public-access.md`
at the repository root.
