# Rear-admiral document revisions

## Intent

Keep changes to an existing issue document in one revision history. A captain
can propose changes and ask their rear admiral to apply them.

## Specification

When `AGENT_TOKEN_AUDIENCE` is set, the API defaults to allowing only people
and rear admirals with a signed agent key token to revise, archive or restore
existing issue documents. Human approval rules still apply. People and active
agents can still create documents. Set `REAR_ADMIRAL_DOCUMENT_WRITES=false`
before upgrading to keep the previous agent edit rules.

Captains give their rear admiral the original request reference, the document
reference and the proposed change. Rear admirals read the current revision
before submitting changes over their signed Subspace connection.

## Delivery

The API tests cover the configuration default and override, signed rear-admiral
writes, and denial for captains and the development listener. There is no UI change.

## Tasks

- [x] Apply the same policy to REST and MCP.
- [x] Document the captain handoff and deployment override.
- [x] Verify signed writes and the compatibility option against PostgreSQL.
