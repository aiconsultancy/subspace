---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-03-sqlite-schema.md]
work-items: []
---

# Match the reference database's lowercase mapping

**Covers:** REQ-03 and case-insensitive uniqueness in REQ-04.

Use the exact lowercase mapping observed on the pinned PostgreSQL Alpine
image. Record a reproducible SQL query that lists changed code points
and a compact generated mapping for SQLite stores. Do not use Bun's
full-string lowercasing or infer the mapping from its Unicode version.
An exhaustive check must reproduce the recorded map; focused cases
cover dotted I, Greek sigma, accented letters, combining characters,
circled letters and supplementary characters.

The Linux ARM64 image index from `subspace-api/compose.yaml` resolves to
`sha256:93f3c32bafb7d4d20965c4df530899ae40923f0ccd63deede2f36681fa0aeceb`.
The VM probe used the image's defaults and init script. PostgreSQL
reported `17.12|en_US.utf8|en_US.utf8|c`. The corpus sorted bytewise. The
lowercase map, as `<source hex>=<target UTF-8 hex>` lines ordered by
source code point, has 1,364 rows and SHA-256
`10d30afbd939df1b1a2a0133b14a3e9f6136fc1b0a09c55f5078c0a8fb0baad9`.

This task supplies the common mapping and its tests. Individual SQLite
stores own comparison keys, their writes and domain-level parity tests.
Leave username rules, PostgreSQL and runtime backend selection alone.

To regenerate the mapping, run these commands from `subspace-api`. Point
`REFERENCE_DATABASE_URL` at a fresh database in the pinned Alpine image.

```sh
psql "$REFERENCE_DATABASE_URL" -v ON_ERROR_STOP=1 -Atf scripts/sqlite-lower-map.sql > lower-map.txt
bun scripts/generate-sqlite-lower.ts < lower-map.txt > src/db/alpine-lower-data.ts
bun test tests/sqlite-lowercase.test.ts
```

When the reference image changes, verify the new map before changing the
expected digest. If an existing SQLite database uses keys from the previous
map, changing the map also requires rebuilding those keys in a migration.

## Evidence

The generated table reproduces the probe's 1,364 mappings byte for byte.
The test checks every Unicode scalar with a nonzero value, plus words
with combining marks and contextual sigma. The integrated run passed
708 tests with no failures or skips. Pinned typecheck and lint passed.
No SQLite name or search query uses the table yet.
