---
from: spec.md
status: approved
created: "2026-12-02"
approval:
  by: "Delivery lead, delegated by the project owner"
  date: "2026-12-02"
work-items: []
---

# Delivery: an opt-in SQLite backend for Subspace API

## Outcome and scope

Deliver REQ-01 through REQ-05 as one API feature. The PostgreSQL settings,
Compose stack, migration history and cross-process notifications stay in
place. Keep the SQLite option private to tests until the complete API works
on it. The fleet installer and IRC storage are excluded. No tracker is
configured for this change. Keep the work local; do not commit or publish
without separate authorisation.

## Implementation approach

Put a typed persistence boundary around each domain's database operations.
Keep authorisation, validation, operation sequencing and HTTP and MCP
responses shared. Move working PostgreSQL queries behind the boundary
without rewriting their SQL or replacing the database triggers. Implement
the same operations with native SQLite queries and a separate SQLite schema.
Expose domain results and narrowly typed conflict outcomes, not query
builders or generic CRUD methods. Infer storage record shapes from the
current schema while introducing the boundary; do not cast SQLite queries
to PostgreSQL types.

```text
                                 ┌─────────────────┐ default  ┌──────────┐
                                 │                 │─────────▶│PostgreSQL│
                                 │                 │          └──────────┘
┌────────────────┐ unit of work  │                 │
│API and commands│──────────────▶│   Persistence   │
└────────────────┘               │                 │
                                 │                 │  opt in  ┌──────────┐
                                 │                 │─────────▶│  SQLite  │
                                 └─────────────────┘          └──────────┘
```

- Select once from validated settings at the composition root. Use
  `DATABASE_BACKEND=sqlite` with an absolute `SQLITE_DATABASE_PATH`. Require
  `DATABASE_URL` for the default and reject conflicting backend settings
  before opening either database.
- Give each operation the transaction it needs. Preserve existing PostgreSQL
  lock strength and repeatable-read snapshots. Use the pinned Effect SQLite
  driver with a scoped, serialised connection, explicit foreign keys and
  `BEGIN IMMEDIATE` for writes. Reads that need a snapshot also run in an
  explicit transaction. Never hold one open for an SSE connection.
- On SQLite, produce audit, inbox and decision outcome records in the same
  transaction as the originating change. Guard the ready-for-agents flag
  and retired and agent usernames in the SQLite write paths and with
  database constraints wherever possible. Keep the corresponding PostgreSQL
  triggers in place. Publish SQLite issue changes with the driver's
  `afterCommit` callback. PostgreSQL continues to use `LISTEN`.
- Use a separate SQLite baseline reflecting the current final schema. The
  SQLite migration lock covers both reading the ledger and applying pending
  migrations. The existing `subspace-api/drizzle/` tree is not changed.
- Start with one end-to-end write through the persistence boundary. If it
  cannot preserve transaction context, snapshots and post-commit delivery
  without a driver type cast, stop before extracting the remaining stores.
  Give domain lanes disjoint source and test paths once the first slice fixes
  the interfaces. The single-statement credential replay gate can be tested
  independently: it does not share the issue work's transaction or event
  contracts.

### Why this design

DeepSeek and Haiku proposed three designs, then Haiku reviewed them
independently. Separate native stores cost more query code but preserve
PostgreSQL lock and transaction behaviour without an unchecked cast. Binding
one shared schema via module conditions would require a custom column and
query interface plus two build modes. Pretending a SQLite driver implements
the PostgreSQL type leaves unsupported methods and transaction arguments
undetected. Neither alternative met the type and regression bar. Reuse the
other designs' schema conformance checks and explicit falsification gates,
not their module conditions or outbox.

## Acceptance and verification

- [x] **REQ-01 and REQ-02.** Run CLI lifecycle scenarios against temporary
  files and the disposable PostgreSQL 17 stack. Exercise conflict refusal,
  `db:migrate --check` exits 0/3/1, migration failure and rerun, competing
  migration commands and the prior PostgreSQL upgrade suite. Confirm
  `git diff --exit-code 25a46e88 -- subspace-api/drizzle` succeeds.
- [x] **REQ-03.** Run the same HTTP and MCP scenarios against each backend.
  Cover both listeners and the IRC hook, every enabled identity provider,
  SQLite administration commands, Unicode and ASCII searches, and paged
  results with ties. Compare generated OpenAPI, not only the stale tracked
  file. Exercise the same transaction snapshots on both backends.
- [x] **REQ-04.** Test concurrent versions, idempotency and credential use,
  foreign-organisation refusal, derived audit and inbox records and decision
  outcomes. Force rollback after related records are written. Assert no
  related records or events escape; check foreign-key integrity on SQLite.
- [x] **REQ-05.** Build and run the image against a dedicated local volume.
  Verify issue and attachment read-back after container replacement and
  after a stopped-instance backup and restore into a new volume.
- [x] **Package checks.** Run the pinned Bun with `bun run typecheck`,
  `bun run lint` and `bun test`, then the PostgreSQL integration suite. Keep
  SQLite integration coverage runnable locally without a PostgreSQL service.

## Dependencies and risks

The pinned Bun, Effect and Drizzle drivers were exercised together in a
disposable SQLite file. A two-write transaction rolled back both writes on
failure and suppressed the callback. The successful transaction committed
both writes and called it once. The host reported SQLite 3.54.0. This proves
the driver primitive, not API parity. The pinned image was available for
the final tests and the restore drill.

The PostgreSQL baseline with synthetic GitHub fixtures had 446 passes, one
pre-existing fixture failure and no skips. After the fixture repair in
task 01, the integrated PostgreSQL run had 449 passes and no failures or
skips. SQLite work must preserve that baseline.

The pinned PostgreSQL 17.12 Alpine image initialises with the libc
`en_US.utf8` locale. A network-disabled VM booted its verified Linux ARM64
image filesystem and ran the image's own initialisation functions. The
Unicode corpus sorted in the same order as `COLLATE "C"`. The database
folded 1,364 Unicode code points to lowercase. SQLite's built-in `lower()`
folds only ASCII, and even per-code-point Bun lowercasing with a correction
for U+0130 disagreed at 124 code points. Use an image-derived mapping for
SQLite comparison keys, and maintain those keys in the same transaction
as the source text. Keep canonical username comparisons ASCII and leave
PostgreSQL's existing queries and operator-defined collations unchanged.
This probe does not verify the packaged API, persistent volume or restore.

The integrated run with the pinned PostgreSQL 17.12 Alpine image and
SQLite passed 1,951 tests across 133 files without failures or skips.
The separate run without a PostgreSQL or external API fixture passed
1,012 tests, with 1,057 fixture-gated skips. SQLite live HTTP and MCP
passed 92 tests with two PostgreSQL-only fixtures skipped. Its integrity
and foreign-key checks passed. The built image recovered an issue,
attachment and signing key after container replacement and a stopped
backup restore. [Task 05](task-05-enable-sqlite.md#evidence) records the
runtime checks. Generated OpenAPI matches `25a46e88` byte for byte.

## Tasks

1. [Repair the PostgreSQL baseline fixture](task-01-postgres-baseline.md).
2. [Prove SQLite file and migration lifecycle](task-02-sqlite-lifecycle.md).
3. [Create the separate SQLite schema](task-03-sqlite-schema.md).
4. [Prove a representative store and commit event](task-04-store-slice.md).
5. [Port remaining stores and enable the option](task-05-enable-sqlite.md).
6. [Separate the live update source](task-06-change-source.md).
7. [Port the atomic credential replay gate](task-07-token-replay.md).
8. [Port scoped fleet lookup](task-08-fleet-lookup.md).
9. [Port project and lead lookup](task-09-project-lookup.md).
10. [Port issue relation page queries](task-10-issue-relations.md).
11. [Port fleet and ship reads](task-11-fleet-reads.md).
12. [Port project listing and issue numbering](task-12-project-operations.md).
13. [Port key token storage and verification](task-13-key-token-storage.md).
14. [Port explicit audit reads and writes](task-14-audit-store.md).
15. [Port decision outcome delivery](task-15-decision-outcome-delivery.md).
16. [Port signed-in member lookup](task-16-member-lookup.md).
17. [Port issue reference lookup](task-17-issue-lookup.md).
18. [Port inbox and subscription operations](task-18-notifications.md).
19. [Port chat upload metadata](task-19-chat-uploads.md).
20. [Match the reference database's lowercase mapping](task-20-sqlite-lowercase.md).
21. [Use comparison keys in SQLite stores](task-21-sqlite-comparison-keys.md).
22. [Port issue snapshot facts](task-22-issue-snapshots.md).
23. [Port issue todo operations](task-23-todos.md).
24. [Port managed-member and caller lookups](task-24-people.md).
25. [Port issue label operations](task-25-labels.md).
26. [Port document type management](task-26-document-types.md).
27. [Port agent credential management](task-27-credential-management.md).
28. [Port saved issue views](task-28-saved-views.md).
29. [Port mention member lookup and validation](task-29-mention-people.md).
30. [Port project updates](task-30-project-updates.md).
31. [Port provider organisation bindings](task-31-provider-bindings.md).
32. [Port issue page ordering and cursor positions](task-32-issue-pages.md).
33. [Port project review and approval settings](task-33-project-review-settings.md).
34. [Port issue filtering and list queries](task-34-issue-filters.md).
35. [Port issue parent eligibility](task-35-issue-parent-eligibility.md).
36. [Port tracker state refresh](task-36-tracker-refresh.md).
37. [Add issue and workflow comparison keys](task-37-issue-comparison-keys.md).
38. [Port project milestones](task-38-project-milestones.md).
39. [Port linked provider accounts](task-39-linked-identities.md).
40. [Port device listing and cascade revocation](task-40-device-revocation.md).
41. [Port issue summaries by ID](task-41-issue-summaries.md).
42. [Port issue relation writes](task-42-issue-relation-writes.md).
43. [Port human approval checks](task-43-human-approvals.md).
44. [Port fleet ownership checks](task-44-fleet-ownership.md).
45. [Port issue detail and linked relation pages](task-45-issue-details.md).
46. [Port IRC sign-in lookups](task-46-irc-sign-in.md).
47. [Port managed issue media references](task-47-issue-media-references.md).
48. [Port project creation and settings](task-48-project-writes.md).
49. [Compose the complete SQLite issue read](task-49-get-issue.md).
50. [Port issue creation](task-50-create-issue.md).
51. [Port the agent listener directory](task-51-agent-directory.md).
52. [Port username allocation and retirement](task-52-usernames.md).
53. [Port workflow and estimate settings](task-53-workflow.md).
54. [Port initiative reads](task-54-initiative-reads.md).
55. [Port attachment removal checks](task-55-attachment-removal-checks.md).
56. [Port attachment and blob reads](task-56-media-reads.md).
57. [Port upload cleanup](task-57-upload-cleanup.md).
58. [Port issue edits and archive](task-58-issue-edits.md).
59. [Port initiative placement lookups](task-59-initiative-placements.md).
60. [Port attachment mutations](task-60-media-writes.md).
61. [Port initiative mutations](task-61-initiative-writes.md).
62. [Port development sign-in bootstrap](task-62-dev-bootstrap.md).
63. [Port provider registration and member provisioning](task-63-member-registration.md).
64. [Port cycle planning and results](task-64-cycles.md).
65. [Port issue document reads and revisions](task-65-document-reads.md).
66. [Port project document references](task-66-project-document-references.md).
67. [Port initiative stakeholder operations](task-67-stakeholders.md).
68. [Port decision reads and search keys](task-68-decision-reads.md).
69. [Port issue comments and timeline](task-69-issue-comments.md).
70. [Port fleet management session reads](task-70-fleet-management.md).
71. [Port model review operations](task-71-model-reviews.md).
72. [Port decision writes and outcomes](task-72-decision-writes.md).
73. [Port fleet and ship writes](task-73-fleet-writes.md).
74. [Port shared pairing invite operations](task-74-pairing-invite-ops.md).
75. [Port GitHub repository mapping and reads](task-75-github-read-settings.md).
76. [Port project support lists](task-76-project-inventory.md).
77. [Port issue move planning](task-77-move-preview.md).
78. [Port GitHub poll bookkeeping](task-78-github-poll.md).
79. [Port pairing invite routes](task-79-invite-routes.md).
80. [Port device pairing redemption](task-80-pairing-redemption.md).
81. [Port owner bootstrap](task-81-owner-bootstrap.md).
82. [Port GitHub event writes](task-82-github-event-writes.md).
83. [Port managed Headscale reconciliation](task-83-headscale-reconcile.md).
84. [Port issue document writes](task-84-issue-document-writes.md).
85. [Port issue move writes](task-85-move-writes.md).
86. [Port the agent catalogue and registration](task-86-agent-writes.md).
87. [Port the Slack decision relay](task-87-slack-decision-relay.md).
88. [Provide a SQLite issue update source](task-88-sqlite-update-source.md).
89. [Port enrolment token management](task-89-enrolment-tokens.md).
90. [Port fleet enrolment redemption](task-90-enrolment-redemption.md).
91. [Port fleet provisioning](task-91-fleet-provisioning.md).
92. [Port enrolment token authentication](task-92-enrolment-auth.md).
93. [Port provisioning's initiative and repository checks](task-93-provisioning-placement.md).
94. [Port shared agent registration and officer reconciliation](task-94-agent-officers.md).
