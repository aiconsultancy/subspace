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

`initialize` advertises `tools`, `resources` and
`extensions["io.modelcontextprotocol/ui"]`. Every client of the main
listener receives the same tool list; hosts without the extension ignore the
UI metadata. The agent listener serves no views, as fleet agents' harnesses
render none: it advertises neither the extension nor the resource, and
offers neither tool below.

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
  it logs that and advertises no UI metadata, so the tools still work as
  text.

## Tools

### `subspace_show`

Read-only presentation tool, visible to the model and the view:
`_meta.ui = { resourceUri, visibility: ["model", "app"] }`. It takes a
selector only and re-reads the current record through the existing
services with the caller's authority. It never accepts titles, HTML, links
or outcomes.

The input is one flat object, because some hosts refuse a top-level union.
`view` is required; the server rejects fields that do not belong to it.

| `view`      | Other fields                              | Read                               |
| ----------- | ----------------------------------------- | ---------------------------------- |
| `issue`     | `issue` (as `subspace_get_issue`)         | `getIssue`                         |
| `queue`     | `limit?`, `cursor?`                       | `memberQueue`                      |
| `issues`    | `filters?` (as `subspace_list_issues`)    | `listIssues`                       |
| `decision`  | `decisionId`                              | `getDecision`, comment redacted    |
| `decisions` | `filters?` (as `subspace_list_decisions`) | `listDecisions`, comments redacted |

The result:

- `content`: one text item, a short Markdown summary that reads well in a
  terminal, such as `NAV-12 · Retry IRC reconnects · In progress · High ·
  Orion`. For a proposed decision it lists the options, marks the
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
  "links": { "web": "https://subspace.example.com" }
}
```

`result` is the unmodified result of the mapped read. `links.web` is the
web app's origin from `MCP_APPS_WEB_URL` (HTTPS, no path), or `null`. The
API reads that setting when it starts and refuses to start with any other
value. The view draws a link only from an exact HTTPS origin. The web app's
routes are `/issues/<identifier>` and `/decisions/<identifier>`. Errors keep
the existing `isError` result.

### `subspace_answer_decision`

The view's answer tool: `_meta.ui = { resourceUri, visibility: ["app"] }`,
so rendering hosts hide it from the model. The server is stateless and
serves the tool to every client of the main listener, so any MCP client can
call it directly, and the server cannot tell a card answer from such a call.
The record therefore says the answer came through the card's tool, as the
host reported it, not that the person used the view. Its description tells
an agent answering for a person to use `subspace_set_decision_status` with
`onBehalf` instead, and the tracker skills forbid agents from calling it.

Input: one flat object, a subset of the decision status change:
`decisionId`, `version`, `status` (`accepted` or `rejected`),
`selectedOptionId?`, `answerNotes?` and `revisionNotes?` (each at most 2,000
characters). The view sends the changes requested of a design or document as
`revisionNotes`, with `request-changes`, and any other comment as
`answerNotes`. The server answers through the decision service in one write,
records the answer channel `mcpApp` and returns the `decision` envelope of
the decision it wrote, so the view can redraw. A stale version returns the
existing 409 problem.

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
  card's tool, as the host reported it) and `mcpAgent`. A client cannot
  write the channel: it follows from the endpoint or tool called, and any MCP
  client can call the card's tool.
- The channel, agent model and evidence are saved with the outcome, its
  revision and the audit event, and are returned on the decision as
  `answerProvenance` (`null` until answered).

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
