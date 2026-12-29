//! Static templates for Borealis API crew (Wren & Kestrel), sub-agents,
//! and nested sub-sessions.

use crate::demo::{ItemTemplate, SessionTemplate, TurnTemplate};
use crate::model::{AgentRole, SessionStatus};

const SRC_LIVE: &str = "opencode.db · Stargate SSE";
const SRC_CHILD: &str = "opencode.db (sub-agent)";
const SRC_ARCHIVE: &str = "opencode.db (AgentsView archive)";
const SHIP_API: &str = "Borealis API";

pub(crate) const API_CREW: &[SessionTemplate] = &[
    SessionTemplate {
        id: "crew-wren",
        session_id: "ses_01JWREN004",
        agent_name: "Wren",
        ship_name: SHIP_API,
        role: AgentRole::Crew,
        parent_id: Some("captain-atlas"),
        thread_id: Some("conv-14"),
        model: "gpt-6.2",
        source: SRC_LIVE,
        status: SessionStatus::Streaming,
        summary: "Building SQLite WAL reader & thread extractor",
        age_minutes: 7,
        turns: &[
            TurnTemplate {
                id: "turn-wren-1",
                started_label: "7m ago",
                status: SessionStatus::Completed,
                tokens_in: 3_420,
                tokens_out: 980,
                thread_id: Some("conv-14"),
                items: &[
                    ItemTemplate::Prompt {
                        author: "Captain Atlas (tsk_402)",
                        text: "Prototype read-only OpenCode SQLite full transcript mining and thread root extraction.",
                    },
                    ItemTemplate::Reasoning(
                        "Before adding a new thread table, check how Stargate already tags pinned prompts across IRC, Slack, and Teams so existing history can be reconstructed directly from SQLite.",
                    ),
                    ItemTemplate::Tool {
                        name: "read_file",
                        summary: "Read Stargate sourceLine() prompt header formatter",
                        input: "{\"path\":\"stargate/src/backends/backend.ts\",\"lines\":\"30-48\"}",
                        output: "Found sourceLine(): s=<transport>;c=<channel>;t=<thread>;m=<msg>;u=<user>[;r=<irc-root>].",
                    },
                    ItemTemplate::FileEdit {
                        path: "stargate/src/transcripts/sqlite-reader.ts",
                        summary: "Open opencode.db in read-only WAL mode and stream parts by message",
                        additions: 11,
                        deletions: 2,
                        diff: "@@ -18,7 +18,16 @@ export function openTranscriptDb(dbPath: string): Database {\n-  return new Database(dbPath);\n+  const db = new Database(dbPath, { readonly: true, create: false });\n+  db.exec(\"PRAGMA query_only = ON; PRAGMA busy_timeout = 1500;\");\n+  return db;\n }\n \n export function listSessionParts(db: Database, sessionId: string) {\n-  return db.query(\"SELECT id, data FROM part WHERE session_id = ?\").all(sessionId);\n+  return db\n+    .query(\n+      \"SELECT id, message_id, data FROM part WHERE session_id = ? ORDER BY rowid ASC\",\n+    )\n+    .all(sessionId);\n }",
                    },
                    ItemTemplate::Reply(
                        "Stargate already stamps every pinned turn with its transport and thread root. Spawning sub-agents to benchmark WAL reads and test thread fixtures.",
                    ),
                ],
            },
            TurnTemplate {
                id: "turn-wren-2",
                started_label: "2m ago",
                status: SessionStatus::Streaming,
                tokens_in: 4_110,
                tokens_out: 1_240,
                thread_id: Some("conv-14"),
                items: &[
                    ItemTemplate::Reasoning(
                        "Opening opencode.db with SQLITE_OPEN_READ_ONLY prevents blocking live OpenCode writes while streaming full parts.",
                    ),
                    ItemTemplate::Tool {
                        name: "spawn_subagent",
                        summary: "Spawned SQLite Transcript Miner to verify recursive parent_id reads",
                        input: "{\"title\":\"SQLite Transcript Miner\",\"scope\":\"verify recursive parent_id reads\"}",
                        output: "{\"sessionId\":\"ses_01JWREN_SUB1\",\"status\":\"running\"}",
                    },
                    ItemTemplate::FileEdit {
                        path: "stargate/src/transcripts/session-tree.ts",
                        summary: "Walk recursive parent_id edges to capture nested sub-sessions",
                        additions: 8,
                        deletions: 3,
                        diff: "@@ -24,9 +24,14 @@ export function loadChildSessions(db: Database, rootId: string) {\n-  return db\n-    .query(\"SELECT id, parent_id, title FROM session WHERE parent_id = ?\")\n-    .all(rootId);\n+  return db\n+    .query(`\n+      WITH RECURSIVE tree(id, parent_id, title, depth) AS (\n+        SELECT id, parent_id, title, 1 FROM session WHERE parent_id = ?\n+        UNION ALL\n+        SELECT s.id, s.parent_id, s.title, t.depth + 1\n+        FROM session s JOIN tree t ON s.parent_id = t.id WHERE t.depth < 4\n+      ) SELECT * FROM tree ORDER BY depth, id\n+    `)\n+    .all(rootId);\n }",
                    },
                ],
            },
        ],
        subagents: &[
            SessionTemplate {
                id: "sub-wren-sqlite",
                session_id: "ses_01JWREN_SUB1",
                agent_name: "SQLite Transcript Miner",
                ship_name: SHIP_API,
                role: AgentRole::Subagent,
                parent_id: Some("crew-wren"),
                thread_id: Some("conv-14"),
                model: "gpt-6.2",
                source: "opencode.db · live stream",
                status: SessionStatus::Streaming,
                summary: "Scanning parent_id tree and message parts in opencode.db",
                age_minutes: 2,
                turns: &[TurnTemplate {
                    id: "turn-sub-w1",
                    started_label: "2m ago",
                    status: SessionStatus::Streaming,
                    tokens_in: 2_190,
                    tokens_out: 870,
                    thread_id: Some("conv-14"),
                    items: &[
                        ItemTemplate::Prompt {
                            author: "Wren",
                            text: "Verify parent_id session trees (including one-level nested sub-agents) and full tool payload decoding from opencode.db.",
                        },
                        ItemTemplate::Reasoning(
                            "Spawning a nested WAL benchmark sub-session to time paged reads under concurrent writes.",
                        ),
                    ],
                }],
                subagents: &[SessionTemplate {
                    id: "sub-wren-bench",
                    session_id: "ses_01JWREN_SUB1A",
                    agent_name: "WAL Benchmark Probe",
                    ship_name: SHIP_API,
                    role: AgentRole::Subsession,
                    parent_id: Some("sub-wren-sqlite"),
                    thread_id: Some("conv-14"),
                    model: "gpt-6.2-mini",
                    source: "opencode.db (nested sub-session)",
                    status: SessionStatus::Completed,
                    summary: "1,000-turn transcript page read in 4.1 ms",
                    age_minutes: 1,
                    turns: &[TurnTemplate {
                        id: "turn-sub-w3",
                        started_label: "1m ago",
                        status: SessionStatus::Completed,
                        tokens_in: 980,
                        tokens_out: 290,
                        thread_id: Some("conv-14"),
                        items: &[
                            ItemTemplate::Prompt {
                                author: "SQLite Transcript Miner",
                                text: "Benchmark paged read latency on a 1,000-turn fixture SQLite database.",
                            },
                            ItemTemplate::Reasoning(
                                "Warm up the WAL index cache with one 50-turn read, then time 20 sequential pages while a background writer appends parts every 25 ms.",
                            ),
                            ItemTemplate::Tool {
                                name: "shell",
                                summary: "Benchmarked 20 paged reads against 1,000-turn WAL fixture",
                                input: "bun run scripts/bench-wal-reads.ts --turns 1000 --page-size 50 --concurrent-writer",
                                output: "p50=4.1ms p95=6.3ms p99=8.0ms busy_retries=0 wal_frames=412",
                            },
                            ItemTemplate::Reply(
                                "Median 4.1 ms per 50-turn page under concurrent WAL writes; zero SQLITE_BUSY retries.",
                            ),
                        ],
                    }],
                    subagents: &[],
                }],
            },
            SessionTemplate {
                id: "sub-wren-tests",
                session_id: "ses_01JWREN_SUB2",
                agent_name: "Fixture Test Runner",
                ship_name: SHIP_API,
                role: AgentRole::Subagent,
                parent_id: Some("crew-wren"),
                thread_id: Some("conv-14"),
                model: "gpt-6.2-mini",
                source: SRC_CHILD,
                status: SessionStatus::Completed,
                summary: "Ran 18 thread correlation fixtures (all green)",
                age_minutes: 5,
                turns: &[TurnTemplate {
                    id: "turn-sub-w2",
                    started_label: "5m ago",
                    status: SessionStatus::Completed,
                    tokens_in: 1_540,
                    tokens_out: 410,
                    thread_id: Some("conv-14"),
                    items: &[
                        ItemTemplate::Prompt {
                            author: "Wren",
                            text: "Run IRC, Slack, and Teams thread correlation fixtures.",
                        },
                        ItemTemplate::Reply(
                            "All 18 fixture cases passed, including multi-thread long-running Captain sessions.",
                        ),
                    ],
                }],
                subagents: &[],
            },
        ],
    },
    SessionTemplate {
        id: "crew-kestrel",
        session_id: "ses_01JKEST005",
        agent_name: "Kestrel",
        ship_name: SHIP_API,
        role: AgentRole::Crew,
        parent_id: Some("captain-atlas"),
        thread_id: Some("conv-11"),
        model: "claude-sonnet-4.6",
        source: SRC_ARCHIVE,
        status: SessionStatus::Completed,
        summary: "Shipped pairing revocation invalidation (CONV-11)",
        age_minutes: 240,
        turns: &[TurnTemplate {
            id: "turn-kestrel-1",
            started_label: "4h ago",
            status: SessionStatus::Completed,
            tokens_in: 5_120,
            tokens_out: 1_610,
            thread_id: Some("conv-11"),
            items: &[
                ItemTemplate::Prompt {
                    author: "Captain Atlas (CONV-11)",
                    text: "Invalidate paired OpenCode sessions when fleet pairing is disabled.",
                },
                ItemTemplate::Tool {
                    name: "bun_test",
                    summary: "Ran pairing revocation test suite (22 passed, 0 failed)",
                    input: "bun test tests/pairing.test.ts",
                    output: "22 pass, 0 fail (revoked tokens return 401 immediately).",
                },
                ItemTemplate::FileEdit {
                    path: "stargate/src/auth/pairing-store.ts",
                    summary: "Reject tokens from disabled fleet pairings on every lookup",
                    additions: 5,
                    deletions: 1,
                    diff: "@@ -61,4 +61,8 @@ export function validatePairingToken(store: Store, tokenHash: string) {\n-  return store.findToken(tokenHash);\n+  const record = store.findToken(tokenHash);\n+  if (!record || !store.isPairingEnabled(record.fleetId)) {\n+    return null;\n+  }\n+  return record;\n }",
                },
                ItemTemplate::Reply(
                    "Paired sessions now revoke cleanly in both PostgreSQL and SQLite stores.",
                ),
            ],
        }],
        subagents: &[SessionTemplate {
            id: "sub-kestrel-mig",
            session_id: "ses_01JKEST_SUB1",
            agent_name: "Migration Diff Check",
            ship_name: SHIP_API,
            role: AgentRole::Subagent,
            parent_id: Some("crew-kestrel"),
            thread_id: Some("conv-11"),
            model: "claude-sonnet-4.6",
            source: SRC_ARCHIVE,
            status: SessionStatus::Completed,
            summary: "Verified SQLite and Postgres revocation queries match",
            age_minutes: 245,
            turns: &[TurnTemplate {
                id: "turn-sub-k1",
                started_label: "4h ago",
                status: SessionStatus::Completed,
                tokens_in: 1_210,
                tokens_out: 340,
                thread_id: Some("conv-11"),
                items: &[
                    ItemTemplate::Prompt {
                        author: "Kestrel",
                        text: "Cross-check revocation predicates across SQLite and PostgreSQL stores.",
                    },
                    ItemTemplate::Reply(
                        "Both stores reject disabled pairing flags atomically on the next read.",
                    ),
                ],
            }],
            subagents: &[],
        }],
    },
];
