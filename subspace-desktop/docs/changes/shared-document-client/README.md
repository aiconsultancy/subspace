# Shared desktop document client

## Intent

Use one document contract for project references, reading and creating
project documents, managing document types and reading an issue's documents
across the configured services.

## Behaviour

The client writes these requests for the shared routes. NETT takes
them under the organisation's prefix. A Subspace API takes them when it lists
`documents` in the features of `/me`, and `issueDocuments` for the documents
of an issue. The client reads `/me` before each request. For an older Subspace
API, `documents/older.rs` rewrites the request for the routes it had. That file
and its tests can be deleted when those servers are no longer supported.

A project's documents are requested by title, the order Subspace has always
used. NETT keeps its own order, by last save. Searches send `query`, and
blank ones are left out.

Document writes keep the server's refusal text and field errors. After a
conflict on a write that carries the project's version, the client reads the
project again. If the version moved, it says so. Otherwise it shows the
server's reason. The person decides whether to try again.

An issue's document with a key, such as `NAV-DOC-4`, opens by that key, as a
link to it does. Only Subspace has these keys, and a link can name a revision.
Any other opens from its issue. Reading by key and listing a project's issue
documents use Subspace's own routes.

## Verification

The client tests exercise the same reads and writes against both shared-route
services and an older Subspace server. They cover conflict recovery, forbidden
and missing records, both validation response shapes, and a lost write reply.
The reads of an issue's documents also run against a Subspace API that shares
the routes of project documents alone.
