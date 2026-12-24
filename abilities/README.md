# Read Subspace with Suco

The optional collection exposes five read-only abilities. It uses the Subspace
API directly. Keep the [Subspace plugin](../agent-skills/README.md) for sign-in,
cards, edits, evidence and IRC.

| Ability                   | Result                                                |
| ------------------------- | ----------------------------------------------------- |
| `find-subspace-projects`  | Projects, status and latest health                    |
| `find-subspace-issues`    | Issues filtered by project, text, tracker or assignee |
| `read-subspace-issue`     | Issue details, children and a page of comments        |
| `find-subspace-decisions` | Decisions filtered by project, issue, text or status  |
| `read-subspace-decision`  | Context, alternatives, choices and any answer         |

## Install

Use [Suco](https://github.com/aiconsultancy/suco) with private helper support
(commit `577b280` or later). Review the collection before installing it.
The next Suco start runs its code with your account's permissions.

```sh
suco add aiconsultancy/subspace
suco run aiconsultancy/read-subspace-issue --input '{"issue":"NAV-12"}'
```

Append an ability name to the first command to install only that ability and
its helpers. Restart an existing Suco MCP server. The corresponding MCP tool
is `aiconsultancy_read-subspace-issue`. The prefix distinguishes the collection
from Suco's built-in abilities during migration.

For local sign-in, connect the Subspace plugin first. Suco uses Node.js 22+
and the helper in `~/.subspace/bin` or under `SUBSPACE_HOME`. Paired devices
sign each request separately. For automation, supply `SUBSPACE_TOKEN` through
the secret store and set `SUBSPACE_API_URL` to the API origin. Use HTTPS
outside loopback. An explicit token requires an explicit API origin, even for local development.

## Check a change

Install the API's dependencies with `mise exec -- bun install --frozen-lockfile`
in `subspace-api/`. Then, in this directory with Bun 1.5.0, Git, Node.js and
OpenSSL with Ed25519 support, run the following commands.

```sh
bun install --frozen-lockfile
bun run check
```

The tests install a pinned fixture from a temporary Git repository, start an
isolated SQLite API and exercise CLI and MCP reads. A separate loopback fixture
checks paired sign-in, comment pagination and failure responses.

The contracts and schemas are adapted from [Suco's Apache-2.0 collection](https://github.com/aiconsultancy/suco/tree/577b280c747d3f9f83bb8fed5eaee3f068ab489d/packages/abilities).
