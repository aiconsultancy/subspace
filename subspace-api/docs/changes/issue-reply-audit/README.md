# Issue reply audit events

## Intent

Let a fleet dispatcher detect new replies to issue comments without scanning
individual issues or needing an explicit mention.

## Specification

A new reply writes an `issueCommentAdded` event in the same transaction as the
comment. Dispatchers use the existing project audit feed and its time filters
and pagination. The event carries the reply, parent and issue IDs and the
actor type. The reply body stays in the issue. Top-level comments and earlier
replies do not enter this feed.

## Delivery

The public API writes the events for both REST and MCP replies through their
shared comment service. The existing project audit permissions apply. This
change uses the existing audit schema and has no UI changes.

## Tasks

- [x] Record new replies through the shared comment service.
- [x] Test human and agent replies and organisation isolation against PostgreSQL.
- [x] Document the audit filter and event fields.
