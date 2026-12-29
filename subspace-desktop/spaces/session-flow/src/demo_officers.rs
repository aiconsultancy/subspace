//! Static templates for Rear Admiral Vega and Captains Atlas & Lark.
//! Each officer runs one long-running session carrying turns from multiple
//! distinct IRC, Slack, and Teams threads.

use crate::demo::{ItemTemplate, SessionTemplate, TurnTemplate};
use crate::demo_crew_desktop::{ATLAS_SUBAGENTS, LARK_SUBAGENTS};
use crate::model::{AgentRole, SessionStatus};

const SRC_LIVE: &str = "opencode.db · Stargate SSE";
const SHIP_FLAGSHIP: &str = "Aurora Flagship";
const SHIP_API: &str = "Borealis API";
const SHIP_DESKTOP: &str = "Borealis Desktop";

pub(crate) const OFFICERS: &[SessionTemplate] = &[
    SessionTemplate {
        id: "admiral-vega",
        session_id: "ses_01JVEGA001",
        agent_name: "Rear Admiral Vega",
        ship_name: SHIP_FLAGSHIP,
        role: AgentRole::RearAdmiral,
        parent_id: None,
        thread_id: None,
        model: "claude-sonnet-4.6",
        source: SRC_LIVE,
        status: SessionStatus::Active,
        summary: "Coordinating 3 threads across Borealis API & Desktop",
        age_minutes: 12,
        turns: &[
            TurnTemplate {
                id: "turn-vega-07",
                started_label: "2d ago",
                status: SessionStatus::Completed,
                tokens_in: 2_140,
                tokens_out: 610,
                thread_id: Some("conv-07"),
                items: &[
                    ItemTemplate::Prompt {
                        author: "operator",
                        text: "s=teams;c=%23desktop;t=1734220800007;m=1734220800007;u=operator\n\nRun a baseline layout and hairline audit across Spaces in Twilight Two.",
                    },
                    ItemTemplate::Reply("Dispatched CONV-07 to Captain Lark on Borealis Desktop."),
                ],
            },
            TurnTemplate {
                id: "turn-vega-11",
                started_label: "4h ago",
                status: SessionStatus::Completed,
                tokens_in: 3_050,
                tokens_out: 820,
                thread_id: Some("conv-11"),
                items: &[
                    ItemTemplate::Prompt {
                        author: "operator",
                        text: "s=slack;c=%23ops;t=1734391200.001100;m=1734391200.001100;u=U01OPER\n\nMake sure disabling fleet pairing revokes paired OpenCode sessions immediately.",
                    },
                    ItemTemplate::Reply("Dispatched CONV-11 to Captain Atlas on Borealis API."),
                ],
            },
            TurnTemplate {
                id: "turn-vega-14",
                started_label: "12m ago",
                status: SessionStatus::Completed,
                tokens_in: 4_820,
                tokens_out: 1_190,
                thread_id: Some("conv-14"),
                items: &[
                    ItemTemplate::Prompt {
                        author: "operator",
                        text: "s=irc;c=%23bridge;t=msg_01JCONV14;m=msg_01JCONV14;u=operator\n\nBuild a read-only Session Flow prototype: Admiral → Captains → Crew, slim sub-agent & nested sub-session mini nodes, full SQLite transcripts, and thread-rooted navigation.",
                    },
                    ItemTemplate::Reasoning(
                        "This spans backend SQLite/thread extraction and the desktop gpui-flow Space. Dispatch backend work to Captain Atlas and desktop work to Captain Lark in this #bridge thread.",
                    ),
                    ItemTemplate::Tool {
                        name: "fleet_dispatch",
                        summary: "Dispatched backend SQLite & thread work to Captain Atlas",
                        input: "{\"target\":\"captain-atlas\",\"thread\":\"msg_01JCONV14\",\"dispatch\":\"Design OpenCode SQLite transcript and thread extraction.\"}",
                        output: "{\"status\":\"sent\",\"dispatchId\":\"dsp_91a4\",\"target\":\"captain-atlas\"}",
                    },
                    ItemTemplate::Tool {
                        name: "fleet_dispatch",
                        summary: "Dispatched desktop gpui-flow Space work to Captain Lark",
                        input: "{\"target\":\"captain-lark\",\"thread\":\"msg_01JCONV14\",\"dispatch\":\"Build Session Flow Space in subspace-desktop using gpui-flow.\"}",
                        output: "{\"status\":\"sent\",\"dispatchId\":\"dsp_91a5\",\"target\":\"captain-lark\"}",
                    },
                    ItemTemplate::Reply(
                        "Dispatched CONV-14 across Borealis API (Captain Atlas) and Borealis Desktop (Captain Lark).",
                    ),
                ],
            },
        ],
        subagents: &[],
    },
    SessionTemplate {
        id: "captain-atlas",
        session_id: "ses_01JATLAS02",
        agent_name: "Captain Atlas",
        ship_name: SHIP_API,
        role: AgentRole::Captain,
        parent_id: Some("admiral-vega"),
        thread_id: None,
        model: "gpt-6.2",
        source: SRC_LIVE,
        status: SessionStatus::Streaming,
        summary: "Reviewing SQLite transcript & thread extractor",
        age_minutes: 11,
        turns: &[
            TurnTemplate {
                id: "turn-atlas-11",
                started_label: "4h ago",
                status: SessionStatus::Completed,
                tokens_in: 3_120,
                tokens_out: 940,
                thread_id: Some("conv-11"),
                items: &[
                    ItemTemplate::Prompt {
                        author: "Rear Admiral Vega",
                        text: "s=slack;c=%23ops;t=1734391200.001100;m=1734391215.001102;u=vega\n\nInvalidate paired OpenCode sessions when fleet pairing is disabled.",
                    },
                    ItemTemplate::Reply(
                        "Assigned Kestrel to implement revocation invalidation; verified 22 passing tests.",
                    ),
                ],
            },
            TurnTemplate {
                id: "turn-atlas-14",
                started_label: "11m ago",
                status: SessionStatus::Streaming,
                tokens_in: 6_140,
                tokens_out: 1_920,
                thread_id: Some("conv-14"),
                items: &[
                    ItemTemplate::Prompt {
                        author: "Rear Admiral Vega",
                        text: "s=irc;c=%23bridge;t=msg_01JATLAS14;m=msg_01JATLAS14;u=vega;r=msg_01JCONV14\n\nDesign OpenCode SQLite transcript extraction and thread root correlation.",
                    },
                    ItemTemplate::Reasoning(
                        "Wren owns the Stargate SQLite path. Assign WAL transcript reading and source-line thread extraction to Wren, while checking schema and auth isolation in parallel.",
                    ),
                    ItemTemplate::Tool {
                        name: "crew_assign",
                        summary: "Assigned SQLite WAL reader & thread extractor to Wren",
                        input: "{\"member\":\"crew-wren\",\"task\":\"Prototype SQLite WAL transcript reader and source-line thread extractor\"}",
                        output: "{\"taskId\":\"tsk_402\",\"state\":\"running\"}",
                    },
                    ItemTemplate::Reply(
                        "Assigned Wren to the SQLite transcript miner and spawned two sub-agents for schema and security checks.",
                    ),
                ],
            },
        ],
        subagents: ATLAS_SUBAGENTS,
    },
    SessionTemplate {
        id: "captain-lark",
        session_id: "ses_01JLARK003",
        agent_name: "Captain Lark",
        ship_name: SHIP_DESKTOP,
        role: AgentRole::Captain,
        parent_id: Some("admiral-vega"),
        thread_id: None,
        model: "claude-opus-5.5",
        source: SRC_LIVE,
        status: SessionStatus::Streaming,
        summary: "Guiding gpui-flow mini nodes & thread mode",
        age_minutes: 10,
        turns: &[
            TurnTemplate {
                id: "turn-lark-07",
                started_label: "2d ago",
                status: SessionStatus::Completed,
                tokens_in: 2_210,
                tokens_out: 680,
                thread_id: Some("conv-07"),
                items: &[
                    ItemTemplate::Prompt {
                        author: "Rear Admiral Vega",
                        text: "s=teams;c=%23desktop;t=1734220800009;m=1734220800009;u=vega;r=1734220800007\n\nAudit desktop workspace dock alignment in Twilight Two.",
                    },
                    ItemTemplate::Reply(
                        "Assigned Beacon to capture baseline screenshots across narrow and wide windows.",
                    ),
                ],
            },
            TurnTemplate {
                id: "turn-lark-14",
                started_label: "10m ago",
                status: SessionStatus::Streaming,
                tokens_in: 5_400,
                tokens_out: 1_580,
                thread_id: Some("conv-14"),
                items: &[
                    ItemTemplate::Prompt {
                        author: "Rear Admiral Vega",
                        text: "s=irc;c=%23bridge;t=msg_01JLARK14;m=msg_01JLARK14;u=vega;r=msg_01JCONV14\n\nBuild Session Flow Space in subspace-desktop with inline sub-agent & nested sub-session nodes and thread filtering.",
                    },
                    ItemTemplate::Reasoning(
                        "OpenCode now supports nested sub-agents one level deeper, so the desktop canvas should use distinct slim mini nodes for sub-agents and nested sub-sessions.",
                    ),
                    ItemTemplate::Tool {
                        name: "crew_assign",
                        summary: "Assigned slim mini-node graph & thread mode to Nova",
                        input: "{\"member\":\"crew-nova\",\"task\":\"Render sub-agents and nested sub-sessions as slim single-line mini nodes and wire thread mode\"}",
                        output: "{\"taskId\":\"tsk_409\",\"state\":\"running\"}",
                    },
                    ItemTemplate::Reply(
                        "Assigned Nova to implement slim sub-agent/sub-session nodes and thread-scoped transcripts.",
                    ),
                ],
            },
        ],
        subagents: LARK_SUBAGENTS,
    },
];
