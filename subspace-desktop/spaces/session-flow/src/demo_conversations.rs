//! Static thread-rooted conversation definitions for the Aurora Demo Fleet,
//! showcasing IRC, Slack, and Teams thread roots across long-running sessions.

use crate::model::SessionStatus;
use crate::records::{ConversationEdge, ConversationThread};
use crate::source_thread::{ThreadRef, ThreadTransport};

struct EdgeSpec {
    id: &'static str,
    source: &'static str,
    target: &'static str,
    label: &'static str,
    active: bool,
}

struct ConversationSpec {
    id: &'static str,
    key: &'static str,
    title: &'static str,
    transport: ThreadTransport,
    channel: &'static str,
    root_id: &'static str,
    age_minutes: u32,
    status: SessionStatus,
    summary: &'static str,
    participants: &'static [&'static str],
    edges: &'static [EdgeSpec],
}

const DEMO_CONVERSATIONS: &[ConversationSpec] = &[
    ConversationSpec {
        id: "conv-14",
        key: "CONV-14",
        title: "Session Flow SQLite & streaming",
        transport: ThreadTransport::Irc,
        channel: "#bridge",
        root_id: "msg_01JCONV14",
        age_minutes: 12,
        status: SessionStatus::Streaming,
        summary: "IRC thread in #bridge spanning Rear Admiral Vega, both Captains, Crew, sub-agents, and a nested sub-session.",
        participants: &[
            "admiral-vega",
            "captain-atlas",
            "captain-lark",
            "crew-wren",
            "crew-nova",
        ],
        edges: &[
            EdgeSpec {
                id: "edge-14-vega-atlas",
                source: "admiral-vega",
                target: "captain-atlas",
                label: "IRC · backend",
                active: true,
            },
            EdgeSpec {
                id: "edge-14-vega-lark",
                source: "admiral-vega",
                target: "captain-lark",
                label: "IRC · desktop",
                active: true,
            },
            EdgeSpec {
                id: "edge-14-atlas-wren",
                source: "captain-atlas",
                target: "crew-wren",
                label: "assign · sqlite miner",
                active: true,
            },
            EdgeSpec {
                id: "edge-14-lark-nova",
                source: "captain-lark",
                target: "crew-nova",
                label: "assign · gpui-flow",
                active: true,
            },
        ],
    },
    ConversationSpec {
        id: "conv-11",
        key: "CONV-11",
        title: "Pairing token revocation fix",
        transport: ThreadTransport::Slack,
        channel: "#ops",
        root_id: "1734391200.001100",
        age_minutes: 240,
        status: SessionStatus::Completed,
        summary: "Slack thread in #ops dispatched inside the same long-running Admiral & Atlas sessions.",
        participants: &["admiral-vega", "captain-atlas", "crew-kestrel"],
        edges: &[
            EdgeSpec {
                id: "edge-11-vega-atlas",
                source: "admiral-vega",
                target: "captain-atlas",
                label: "Slack · pairing",
                active: false,
            },
            EdgeSpec {
                id: "edge-11-atlas-kestrel",
                source: "captain-atlas",
                target: "crew-kestrel",
                label: "assign · revoke",
                active: false,
            },
        ],
    },
    ConversationSpec {
        id: "conv-07",
        key: "CONV-07",
        title: "Desktop layout baseline pass",
        transport: ThreadTransport::Teams,
        channel: "#desktop",
        root_id: "1734220800007",
        age_minutes: 2_880,
        status: SessionStatus::Completed,
        summary: "Teams thread in #desktop routed through the same long-running Admiral & Lark sessions.",
        participants: &["admiral-vega", "captain-lark", "crew-beacon"],
        edges: &[
            EdgeSpec {
                id: "edge-07-vega-lark",
                source: "admiral-vega",
                target: "captain-lark",
                label: "Teams · audit",
                active: false,
            },
            EdgeSpec {
                id: "edge-07-lark-beacon",
                source: "captain-lark",
                target: "crew-beacon",
                label: "assign · capture",
                active: false,
            },
        ],
    },
];

pub(crate) fn demo_conversations() -> Vec<ConversationThread> {
    DEMO_CONVERSATIONS
        .iter()
        .map(|spec| ConversationThread {
            id: spec.id.to_owned(),
            key: spec.key.to_owned(),
            title: spec.title.to_owned(),
            thread_ref: ThreadRef::new(spec.transport, spec.channel, spec.root_id),
            age_minutes: spec.age_minutes,
            status: spec.status,
            summary: spec.summary.to_owned(),
            participant_ids: spec
                .participants
                .iter()
                .map(|id| (*id).to_owned())
                .collect(),
            edges: spec
                .edges
                .iter()
                .map(|edge| ConversationEdge {
                    id: edge.id.to_owned(),
                    source: edge.source.to_owned(),
                    target: edge.target.to_owned(),
                    label: edge.label.to_owned(),
                    active: edge.active,
                    conversation_id: spec.id.to_owned(),
                })
                .collect(),
        })
        .collect()
}
