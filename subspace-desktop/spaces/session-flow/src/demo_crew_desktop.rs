//! Static templates for Borealis Desktop crew (Nova & Beacon) and sub-agents.

use crate::demo::{ItemTemplate, SessionTemplate, TurnTemplate};
use crate::model::{AgentRole, SessionStatus};

const SRC_LIVE: &str = "opencode.db · Stargate SSE";
const SRC_CHILD: &str = "opencode.db (sub-agent)";
const SRC_ARCHIVE: &str = "opencode.db (AgentsView archive)";
const SHIP_API: &str = "Borealis API";
const SHIP_DESKTOP: &str = "Borealis Desktop";

pub(crate) const ATLAS_SUBAGENTS: &[SessionTemplate] = &[
    SessionTemplate {
        id: "sub-atlas-schema",
        session_id: "ses_01JATLAS_SUB1",
        agent_name: "Schema Verifier",
        ship_name: SHIP_API,
        role: AgentRole::Subagent,
        parent_id: Some("captain-atlas"),
        thread_id: Some("conv-14"),
        model: "gpt-6.2-mini",
        source: SRC_CHILD,
        status: SessionStatus::Completed,
        summary: "Mapped session, message, and part tables in opencode.db",
        age_minutes: 9,
        turns: &[TurnTemplate {
            id: "turn-sub-v1",
            started_label: "9m ago",
            status: SessionStatus::Completed,
            tokens_in: 2_310,
            tokens_out: 640,
            thread_id: Some("conv-14"),
            items: &[
                ItemTemplate::Prompt {
                    author: "Captain Atlas",
                    text: "Inspect OpenCode SQLite tables for parent_id linkage and message parts.",
                },
                ItemTemplate::Tool {
                    name: "sqlite_schema",
                    summary: "Inspected session, message, and part table columns",
                    input: ".schema session message part",
                    output: "session(id, parent_id, title); message(id, session_id, data); part(id, message_id, session_id, data)",
                },
                ItemTemplate::Reply(
                    "Confirmed `session.parent_id` links nested sub-agents and sub-sessions cleanly and `part.data` keeps full tool payloads.",
                ),
            ],
        }],
        subagents: &[],
    },
    SessionTemplate {
        id: "sub-atlas-security",
        session_id: "ses_01JATLAS_SUB2",
        agent_name: "Auth Boundary Reviewer",
        ship_name: SHIP_API,
        role: AgentRole::Subagent,
        parent_id: Some("captain-atlas"),
        thread_id: Some("conv-14"),
        model: "claude-sonnet-4.6",
        source: SRC_LIVE,
        status: SessionStatus::Streaming,
        summary: "Auditing officer socket isolation and no-store headers",
        age_minutes: 4,
        turns: &[TurnTemplate {
            id: "turn-sub-v2",
            started_label: "4m ago",
            status: SessionStatus::Streaming,
            tokens_in: 3_080,
            tokens_out: 720,
            thread_id: Some("conv-14"),
            items: &[
                ItemTemplate::Prompt {
                    author: "Captain Atlas",
                    text: "Confirm transcript and thread routes stay operator-only, read-only, and off officer sockets.",
                },
                ItemTemplate::Reasoning(
                    "Checking GET/HEAD enforcement, Cache-Control: no-store, and verifying no credentials enter URLs.",
                ),
            ],
        }],
        subagents: &[],
    },
];

pub(crate) const LARK_SUBAGENTS: &[SessionTemplate] = &[SessionTemplate {
    id: "sub-lark-layout",
    session_id: "ses_01JLARK_SUB1",
    agent_name: "GPUI Flow Spike",
    ship_name: SHIP_DESKTOP,
    role: AgentRole::Subagent,
    parent_id: Some("captain-lark"),
    thread_id: Some("conv-14"),
    model: "claude-sonnet-4.6",
    source: SRC_CHILD,
    status: SessionStatus::Completed,
    summary: "Verified slim mini-card styling with Subspace Tokens",
    age_minutes: 8,
    turns: &[TurnTemplate {
        id: "turn-sub-l1",
        started_label: "8m ago",
        status: SessionStatus::Completed,
        tokens_in: 1_890,
        tokens_out: 510,
        thread_id: Some("conv-14"),
        items: &[
            ItemTemplate::Prompt {
                author: "Captain Lark",
                text: "Verify gpui-flow renders slim sub-agent and nested sub-session nodes cleanly in Twilight Two.",
            },
            ItemTemplate::Reply(
                "Confirmed 32 px slim CardStyle::Inset pills render crisply with zero edge crossings.",
            ),
        ],
    }],
    subagents: &[],
}];

pub(crate) const DESKTOP_CREW: &[SessionTemplate] = &[
    SessionTemplate {
        id: "crew-nova",
        session_id: "ses_01JNOVA06",
        agent_name: "Nova",
        ship_name: SHIP_DESKTOP,
        role: AgentRole::Crew,
        parent_id: Some("captain-lark"),
        thread_id: Some("conv-14"),
        model: "claude-opus-5.5",
        source: SRC_LIVE,
        status: SessionStatus::Streaming,
        summary: "Rendering slim sub-agent/sub-session nodes & threads",
        age_minutes: 6,
        turns: &[TurnTemplate {
            id: "turn-nova-1",
            started_label: "6m ago",
            status: SessionStatus::Streaming,
            tokens_in: 7_280,
            tokens_out: 2_310,
            thread_id: Some("conv-14"),
            items: &[
                ItemTemplate::Prompt {
                    author: "Captain Lark (tsk_409)",
                    text: "Render sub-agents and nested sub-sessions as distinct slim single-line mini nodes on the main graph and support both All sessions and Follow thread modes.",
                },
                ItemTemplate::Reasoning(
                    "OpenCode now lets sub-agents spawn child sub-sessions one level deeper, so keep slim 32 px single-line mini nodes while measuring a recursive rightward MiniForest and styling sub-sessions with a flush amber accent.",
                ),
                ItemTemplate::Tool {
                    name: "edit_file",
                    summary: "Updated mini-node placement to lay out recursive sub-session trees",
                    input: "{\"path\":\"spaces/session-flow/src/layout_tiers.rs\",\"fn\":\"plan_mini_forest\"}",
                    output: "Applied depth-first pre-order mini-forest placement for sub-agents and nested sub-sessions.",
                },
                ItemTemplate::FileEdit {
                    path: "spaces/session-flow/src/layout.rs",
                    summary: "Differentiate Subagent (inset magenta) and Subsession (flush amber) mini cards",
                    additions: 12,
                    deletions: 3,
                    diff: "@@ -221,9 +221,18 @@ pub(crate) fn make_mini_node(\n     let mut node = FlowNode::new(session.id.clone(), x, y)\n         .label(session.agent_name.clone())\n         .node_type(session.role.node_type())\n-        .size(MINI_WIDTH, MINI_HEIGHT)\n+        .size(mini_width_for(session.role), MINI_HEIGHT)\n         .handles(handles);\n-    node.card_style = SUBAGENT_CARD_STYLE;\n+    node.card_style = match session.role {\n+        AgentRole::Subsession => SUBSESSION_CARD_STYLE,\n+        AgentRole::RearAdmiral\n+        | AgentRole::Captain\n+        | AgentRole::Crew\n+        | AgentRole::Subagent => SUBAGENT_CARD_STYLE,\n+    };\n     node.connectable = false;\n     node\n }",
                },
                ItemTemplate::FileEdit {
                    path: "spaces/session-flow/src/card.rs",
                    summary: "Add amber ↳ prefix on nested Subsession mini nodes",
                    additions: 9,
                    deletions: 1,
                    diff: "@@ -116,5 +116,13 @@ fn mini_node_body(session: &SessionRecord, accent: Hsla, tokens: &Tokens) -> Div\n     let mut left = h_flex().flex_1().min_w_0().items_center().gap(px(STATUS_GAP_PX));\n+    if session.role == AgentRole::Subsession {\n+        left = left.child(\n+            div()\n+                .flex_shrink_0()\n+                .text_size(px(EYEBROW_FONT_PX))\n+                .text_color(accent)\n+                .child(\"↳\"),\n+        );\n+    }\n     left = left.child(dot).child(name);",
                },
                ItemTemplate::Reply(
                    "Inline sub-agent/sub-session mini nodes and thread-scoped transcripts are wired to gpui-flow.",
                ),
            ],
        }],
        subagents: &[
            SessionTemplate {
                id: "sub-nova-cards",
                session_id: "ses_01JNOVA_SUB1",
                agent_name: "Card Contrast Audit",
                ship_name: SHIP_DESKTOP,
                role: AgentRole::Subagent,
                parent_id: Some("crew-nova"),
                thread_id: Some("conv-14"),
                model: "claude-sonnet-4.6",
                source: SRC_CHILD,
                status: SessionStatus::Completed,
                summary: "Checked Twilight Two & Cupertino Dark contrast >= 4.5:1",
                age_minutes: 4,
                turns: &[TurnTemplate {
                    id: "turn-sub-t1",
                    started_label: "4m ago",
                    status: SessionStatus::Completed,
                    tokens_in: 1_620,
                    tokens_out: 480,
                    thread_id: Some("conv-14"),
                    items: &[
                        ItemTemplate::Prompt {
                            author: "Nova",
                            text: "Verify slim sub-agent & sub-session contrast against tokens.pane in Twilight Two.",
                        },
                        ItemTemplate::Reply(
                            "All labels pass WCAG AA (>= 4.5:1) using flow_tokens.",
                        ),
                    ],
                }],
                subagents: &[],
            },
            SessionTemplate {
                id: "sub-nova-stream",
                session_id: "ses_01JNOVA_SUB2",
                agent_name: "Stream Lifecycle Check",
                ship_name: SHIP_DESKTOP,
                role: AgentRole::Subagent,
                parent_id: Some("crew-nova"),
                thread_id: Some("conv-14"),
                model: "claude-sonnet-4.6",
                source: SRC_LIVE,
                status: SessionStatus::Active,
                summary: "Ensuring background stream task drops cleanly on pause",
                age_minutes: 2,
                turns: &[TurnTemplate {
                    id: "turn-sub-t2",
                    started_label: "2m ago",
                    status: SessionStatus::Active,
                    tokens_in: 1_940,
                    tokens_out: 520,
                    thread_id: Some("conv-14"),
                    items: &[
                        ItemTemplate::Prompt {
                            author: "Nova",
                            text: "Check that live streaming timers pause cleanly without duplicate tasks.",
                        },
                        ItemTemplate::Reply(
                            "Verified Task handle lifecycle across pause/resume transitions.",
                        ),
                    ],
                }],
                subagents: &[],
            },
        ],
    },
    SessionTemplate {
        id: "crew-beacon",
        session_id: "ses_01JBEAC007",
        agent_name: "Beacon",
        ship_name: SHIP_DESKTOP,
        role: AgentRole::Crew,
        parent_id: Some("captain-lark"),
        thread_id: Some("conv-07"),
        model: "gpt-6.2",
        source: SRC_ARCHIVE,
        status: SessionStatus::Idle,
        summary: "Completed workspace dock baseline screenshots (CONV-07)",
        age_minutes: 2_880,
        turns: &[TurnTemplate {
            id: "turn-beacon-1",
            started_label: "2d ago",
            status: SessionStatus::Completed,
            tokens_in: 3_110,
            tokens_out: 890,
            thread_id: Some("conv-07"),
            items: &[
                ItemTemplate::Prompt {
                    author: "Captain Lark (CONV-07)",
                    text: "Capture Twilight Two screenshots across narrow and wide windows to check hairline alignment.",
                },
                ItemTemplate::Reply(
                    "All strip heights match across navigator, tab bar, and inspector; zero double hairlines found.",
                ),
            ],
        }],
        subagents: &[],
    },
];
