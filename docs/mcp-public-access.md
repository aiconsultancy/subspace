# Hosted MCP clients: claude.ai, Claude mobile and ChatGPT

The Subspace API's MCP endpoint, `/mcp`, normally serves only native clients
on a private route: Subspace Desktop, local agents and the fleet's officers.
This guide lets people also use Subspace from **hosted** MCP clients, such as
claude.ai on the web, the Claude desktop and mobile apps, and ChatGPT. Each
person signs in with their own WorkOS account, and the client then acts as
that person, with their membership, role and initiative access. Subspace's
issue and decision views (MCP Apps) render in the Claude apps that support
them.

It is off by default. Turning it on is an operator decision.

Coding agents: explain the trade-off below to the user before changing
anything. Ask before creating a public hostname, changing WorkOS settings or
publishing a route.

## The trade-off

A fleet is [private by default](private-access.md): nothing on the VM faces
the internet. Hosted clients connect from their providers' servers, not from
the person's computer, so they need a public HTTPS route to `/mcp`. This guide
publishes exactly three paths through an outbound tunnel and nothing else:

| Path | What it is | Authentication |
| --- | --- | --- |
| `/mcp` | The MCP endpoint | A valid access token on every request |
| `/.well-known/oauth-protected-resource` | OAuth protected resource metadata (RFC 9728) | None: public, holds no secret |
| `/.well-known/oauth-protected-resource/mcp` | The same document, at the path clients try first | None |

What you accept by publishing them:

- **The API process faces the internet** on these paths. Every `/mcp`
  request without a valid token is refused with `401`, but the process still
  parses it.
- **A hosted client holds people's tokens.** Anthropic or OpenAI stores each
  person's AuthKit access and refresh tokens and calls Subspace for them.
- **The model acts with the person's permissions**, including writes such as
  editing issues or answering decisions. Content it reads, such as issue text,
  can try to steer it (prompt injection).

Keep the rest of the API, the web app, IRC and the agent listener private.
Use this only with production sign-in: `NODE_ENV=production`,
`ENABLE_DEV_AUTH=false`, `workos` in `AUTH_PROVIDERS` and `AGENT_PORT` empty.
**Never publish an API with development sign-in**: reaching it is enough to
act as its administrator.

## How it works

1. The client calls `/mcp` without a token. The API answers `401` with
   `WWW-Authenticate: Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"`.
2. The client reads that document. It names the resource,
   `https://mcp.example.com/mcp`, and your WorkOS AuthKit domain as the
   authorisation server.
3. The client reads AuthKit's metadata, identifies itself with a Client ID
   Metadata Document (or registers through Dynamic Client Registration) and
   sends the person to AuthKit to sign in, asking for a token for the
   resource.
4. AuthKit issues an access token whose audience (`aud`) is the resource and
   which names the person (`sub`) and their organisation (`org_id`).
5. The API accepts that token on `/mcp` only, when its issuer is exactly one of
   `MCP_AUTHORIZATION_SERVERS`, it is signed with RS256 by that issuer's keys
   (`<issuer>/oauth2/jwks`), its audience is exactly `MCP_RESOURCE_URL`, it
   names a person and an organisation, and it is not an AI agent's
   (`sub_profile`) or an exchanged (`act`) token. The person must then be an
   active member, as with any other sign-in.

These tokens are not the API's own WorkOS session tokens. Their issuer and
keys are the AuthKit domain's, `client_id` names the MCP client rather than
the API's `WORKOS_CLIENT_ID`, and they need not carry `sid`, so the existing
WorkOS verification refuses them. While both OAuth settings are set, it also
refuses any token whose audience includes `MCP_RESOURCE_URL`, so a hosted
client's token stays on `/mcp` even when its issuer is also `WORKOS_ISSUER`
and it happens to carry `sid` and no `client_id`. The separate check above
applies only to `/mcp`, and only while both OAuth settings are set. Once you
turn hosted access off, `/mcp` refuses hosted tokens, but one already issued
that would also pass as a session token, as above, works on REST and
`/mcp`, as a session token, until it expires. Set `WORKOS_AUDIENCE` if AuthKit gives your session tokens an
audience: the session verifier then refuses any other audience, whatever the
MCP settings.

## 1. Set up WorkOS AuthKit

You need WorkOS sign-in already working for the API, as the
[API guide](../subspace-api/README.md#external-sign-in) describes, and every
person who will connect provisioned as a member with
[the membership command](../subspace-api/README.md#the-membership-command).

In the WorkOS dashboard:

1. **Find the AuthKit domain.** It is your environment's AuthKit domain, or
   your custom authentication domain if you set one. Check that it serves
   authorisation server metadata, and note its `issuer`:

   ```sh
   curl -s https://auth.example.com/.well-known/oauth-authorization-server
   ```

   `MCP_AUTHORIZATION_SERVERS` must equal that `issuer` exactly, with no
   trailing slash.
2. **Turn on Client ID Metadata Document** under **Connect › Configuration**.
   It is off by default. Claude uses it only when the metadata above shows
   `"client_id_metadata_document_supported": true` and lists `"none"` in
   `token_endpoint_auth_methods_supported`, and otherwise falls back to
   Dynamic Client Registration. Turn on Dynamic Client Registration only for a
   client that needs it: it adds a client registration for every new
   connection.
3. **Add a Resource Indicator** with exactly the value of `MCP_RESOURCE_URL`,
   such as `https://mcp.example.com/mcp`. Without one, AuthKit ignores the
   client's `resource` and issues tokens for the environment's default
   audience, which the API refuses.

Tokens name the organisation the person chose at sign-in. AuthKit selects it
for someone with one organisation membership and asks someone with several.
It must be the WorkOS organisation the Subspace organisation signs in with: a
token for another organisation, or without one, is refused.

## 2. Configure the API

Add the three settings to the API's environment. On a fleet VM, add them to
the root-only `/root/fleet/api.env`, then apply them from your computer with
`./install.sh --yes`, using the same `--target` as the install, if any. Setup
keeps settings it does not manage.

```dotenv
MCP_ALLOWED_ORIGINS=https://claude.ai
MCP_RESOURCE_URL=https://mcp.example.com/mcp
MCP_AUTHORIZATION_SERVERS=https://auth.example.com
```

| Setting | Meaning |
| --- | --- |
| `MCP_ALLOWED_ORIGINS` | Exact HTTPS origins, comma separated, admitted to `/mcp` beside clients that send no `Origin`. Any other `Origin` is still refused with `403`. No path, trailing slash or wildcard. |
| `MCP_RESOURCE_URL` | The public HTTPS URL of `/mcp` in canonical form: lower-case host, no default port, no trailing slash. People enter exactly this URL in Claude. |
| `MCP_AUTHORIZATION_SERVERS` | The AuthKit issuer, comma separated if more than one. Claude uses only the first. List only your own environment's AuthKit domain: the API maps these tokens to WorkOS members. |

The API refuses to start with an invalid value, or with both OAuth settings
but without WorkOS sign-in. With only one of the two, the metadata paths
return `404`, `401` responses carry no pointer and AuthKit tokens for MCP
clients are refused.

The origin allow-list only lets a hosted client's request past the API's
refusal of browser origins, which protects local listeners from web pages. It
grants nothing by itself: every request still needs a valid token, and the API
sends no CORS headers. Claude may send `Origin: https://claude.ai` from its
servers. ChatGPT's documentation names no origin; if its requests are refused
with `403` and `This MCP endpoint accepts native clients.`, add the origin it
sends.

## 3. Publish only `/mcp` and the metadata

Use an outbound tunnel, so the VM opens no inbound port. With Cloudflare Zero
Trust, add a public hostname to the fleet's tunnel (see
[Private access](private-access.md#cloudflare-zero-trust)) that sends exactly
the three paths to the API on loopback and returns `404` for everything else.
In a locally managed tunnel's `config.yml`:

```yaml
ingress:
  - hostname: mcp.example.com
    path: ^/mcp$
    service: http://127.0.0.1:3000
  - hostname: mcp.example.com
    path: ^/\.well-known/oauth-protected-resource(/mcp)?$
    service: http://127.0.0.1:3000
  - service: http_status:404
```

In the dashboard, add two routes for the same hostname with those path
expressions and the **HTTP** service `127.0.0.1:3000`. `cloudflared` runs as
root, which the lockdown admits to the API's port. Publish nothing else on
this hostname: not `/`, `/api`, `/health`, `/openapi.json`, `/config.json`,
the web app, IRC or the agent listener.

Do not put Cloudflare Access or another identity login in front of these
paths: the clients' servers cannot sign in to it, and the API checks every
token itself. The hostname must not redirect to another host, because Claude
drops the `Authorization` header on such a redirect.

Check from a network outside the fleet's:

```sh
curl -i https://mcp.example.com/.well-known/oauth-protected-resource/mcp
curl -i https://mcp.example.com/mcp -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"ping"}'
curl -i https://mcp.example.com/api/v1/me
```

The first returns `200` with the metadata, uncached. The second returns `401`
with the `WWW-Authenticate` pointer. The third returns the tunnel's `404`.

## 4. Add the connector

In Claude, on a Free, Pro, Max or Ultra plan, each person opens the
**Connectors** directory in claude.ai, selects **Add**, then
**Add custom connector**, and enters `https://mcp.example.com/mcp`. On a Team
or Enterprise plan, an Owner adds it once under
**Organization settings › Connectors**: **Add**, then the custom connector
option, with the type **Web**. Members then find it, labelled as custom, in
their own connectors. Keep the detected OAuth sign-in and Claude's own OAuth
client (CIMD) unless you turned on only Dynamic Client Registration. Claude's
menus change from time to time; its connector documentation has the current
labels.

What each person sees:

1. **Connect** on the connector, which opens a sign-in window at your AuthKit
   domain.
2. Their usual WorkOS sign-in, such as the organisation's SSO, and the choice
   of organisation if they belong to several.
3. AuthKit's prompt to allow the client access, then back to Claude, where the
   connector shows as connected and its tools are available in chats.

The connection belongs to their Claude account, so it also works in the
Claude desktop and mobile apps. Claude acts as them: what it reads and writes
is limited to what they may read and write, and it is recorded as theirs. The
server's instructions ask the model to start any text it writes with
`On behalf of <Name> (<model and version>):`. Someone who signs in without an
active membership is refused with `403` and
`An active organisation membership is required.`; add them with the
membership command.

ChatGPT supports OAuth only, through the same metadata, with Client ID
Metadata Documents or Dynamic Client Registration. Add it in ChatGPT's
connector settings with the same URL.

Connected clients can list and mark the signed-in member's inbox using the
[notification tools](../subspace-api/docs/notifications.md#mcp-tools).

## MCP Apps views

Once connected, Claude renders Subspace's issue, queue and decision views
inline in claude.ai and in the Claude apps, including mobile, wherever it
supports MCP Apps. Other clients receive the same results as text. A person
can answer a decision from its view, which records the answer channel
`mcpApp`. The [MCP Apps contract](../subspace-api/docs/changes/mcp-apps/README.md)
describes the views and tools.

The API offers the views to every client, and the card's answer tool only
to a client that declares MCP Apps support when it connects, which it keeps
in an MCP session. The route must pass the `Mcp-Session-Id` request and
response headers unchanged. A session needs no setting and no sticky
routing: every API process accepts it.

## Turn it off

1. Remove `MCP_RESOURCE_URL`, `MCP_AUTHORIZATION_SERVERS` and
   `MCP_ALLOWED_ORIGINS` from the API's environment and apply the change. The
   API then refuses AuthKit tokens for MCP clients and every `Origin`, and
   serves `404` for the metadata paths.
2. Remove the tunnel's routes and the hostname's DNS record.
3. Remove the connector in Claude: each person in **your connectors**, or an
   Owner in **Organization settings › Connectors**.
4. In WorkOS, remove the Resource Indicator, and turn off Client ID Metadata
   Document and Dynamic Client Registration if nothing else uses them.

Claude caches the discovery documents for about five minutes.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| Claude reports that it couldn't reach the server | The metadata paths are not published, or return `404` because one OAuth setting is missing. |
| Sign-in completes, then Claude asks again or fails | No Resource Indicator equal to `MCP_RESOURCE_URL`, the URL entered in Claude differs from it, or `MCP_AUTHORIZATION_SERVERS` differs from AuthKit's `issuer`, for example by a trailing slash. |
| `403` `An active organisation membership is required.` | The person is not an active member, or chose another organisation at sign-in. |
| `403` `This MCP endpoint accepts native clients.` | The client sent an `Origin` that `MCP_ALLOWED_ORIGINS` does not list. |
