//! Entry point for fleet graph layout, node builders (full session cards,
//! slim sub-agent nodes, and distinct nested sub-session nodes), and walking.

use std::collections::BTreeSet;
use std::sync::Arc;

use gpui_flow::{Accent, CardStyle, CornerCurve, FlowEdge, FlowNode, HandleDef, HandlePosition};

use crate::layout_edges::deduplicate_edges;
use crate::layout_geometry::TierContext;
use crate::layout_tiers::place_fleet_tiers;
use crate::model::{AgeFilter, AgentRole, GraphScope, WalkDirection};
use crate::records::{
    ConversationEdge, ConversationThread, FleetData, SessionRecord, find_conversation,
    visible_conversations,
};

pub(crate) const NODE_WIDTH: f32 = 248.0;
pub(crate) const NODE_HEIGHT: f32 = 88.0;
pub(crate) const MINI_WIDTH: f32 = 196.0;
pub(crate) const SUBSESSION_WIDTH: f32 = 188.0;
pub(crate) const MINI_HEIGHT: f32 = 32.0;
pub(crate) const HORIZONTAL_GAP: f32 = 34.0;
pub(crate) const VERTICAL_GAP: f32 = 120.0;
pub(crate) const HALF: f32 = 0.5;
pub(crate) const MAX_SUB_DEPTH: usize = 4;

pub(crate) const HANDLE_IN: &str = "in";
pub(crate) const HANDLE_OUT: &str = "out";
pub(crate) const HANDLE_SUB_OUT: &str = "sub-out";
pub(crate) const HANDLE_SUB_IN: &str = "sub-in";

const CARD_STYLE: CardStyle = CardStyle {
    accent: Accent::Inset,
    width: 3,
    gap: 10,
    inset: 10,
    rail_radius: 2,
    radius: 8,
    curve: CornerCurve::Continuous,
};

const SUBAGENT_CARD_STYLE: CardStyle = CardStyle {
    accent: Accent::Inset,
    width: 2,
    gap: 7,
    inset: 6,
    rail_radius: 1,
    radius: 6,
    curve: CornerCurve::Continuous,
};

const SUBSESSION_CARD_STYLE: CardStyle = CardStyle {
    accent: Accent::Flush,
    width: 3,
    gap: 7,
    inset: 4,
    rail_radius: 1,
    radius: 6,
    curve: CornerCurve::Continuous,
};

/// Built `gpui-flow` graph plus its deterministic hop walk order.
#[derive(Clone, Debug, Default)]
pub(crate) struct BuiltGraph {
    pub nodes: Vec<FlowNode>,
    pub edges: Vec<FlowEdge>,
    pub walk_order: Vec<String>,
}

/// Colour palette values passed into layout for edge styling.
#[derive(Clone, Copy, Debug)]
pub(crate) struct EdgeColors {
    pub active: u32,
    pub settled: u32,
    pub subagent: u32,
    pub subsession: u32,
}

/// Geometry and handle flags for placing one full session `FlowNode`.
#[derive(Clone, Copy, Debug)]
pub(crate) struct NodePlacement {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub has_target: bool,
    pub has_source: bool,
    pub has_sub_source: bool,
}

impl NodePlacement {
    pub(crate) fn fleet(
        x: f32,
        y: f32,
        has_target: bool,
        has_source: bool,
        has_sub_source: bool,
    ) -> Self {
        Self {
            x,
            y,
            width: NODE_WIDTH,
            height: NODE_HEIGHT,
            has_target,
            has_source,
            has_sub_source,
        }
    }
}

/// Width of one slim mini node based on whether it is a sub-agent or sub-session.
pub(crate) fn mini_width_for(role: AgentRole) -> f32 {
    match role {
        AgentRole::Subsession => SUBSESSION_WIDTH,
        AgentRole::RearAdmiral | AgentRole::Captain | AgentRole::Crew | AgentRole::Subagent => {
            MINI_WIDTH
        }
    }
}

/// Build the primary Rear Admiral → Captains → Crew graph with optional inline
/// recursive slim sub-agent and nested sub-session mini nodes.
pub(crate) fn build_fleet_graph(
    data: &FleetData,
    filter: AgeFilter,
    scope: &GraphScope,
    show_subagents: bool,
    colors: EdgeColors,
) -> BuiltGraph {
    let conversations = selected_conversations(data, filter, scope);
    let (mut visible_ids, mut raw_edges) = collect_conversation_items(&conversations);
    if *scope == GraphScope::AllSessions {
        for session in &data.sessions {
            if filter.includes_age(session.age_minutes) {
                visible_ids.insert(session.id.clone());
            }
        }
        append_hierarchy_edges(&data.sessions, &visible_ids, &mut raw_edges);
    }
    let sessions = visible_sessions(data, &visible_ids);
    if sessions.is_empty() {
        return BuiltGraph::default();
    }

    let ctx = TierContext {
        show_subagents,
        thread_filter: resolve_thread_filter(data, scope),
        colors,
    };
    let (nodes, sub_edges, walk_order) = place_fleet_tiers(&sessions, ctx);
    let placed_tier_ids: BTreeSet<String> =
        sessions.iter().map(|session| session.id.clone()).collect();
    let mut edges = deduplicate_edges(raw_edges, &placed_tier_ids, colors);
    edges.extend(sub_edges);
    BuiltGraph {
        nodes,
        edges,
        walk_order,
    }
}

fn append_hierarchy_edges(
    sessions: &[Arc<SessionRecord>],
    visible_ids: &BTreeSet<String>,
    raw_edges: &mut Vec<ConversationEdge>,
) {
    for session in sessions {
        let Some(parent) = session.parent_id.as_deref() else {
            continue;
        };
        if !visible_ids.contains(&session.id) || !visible_ids.contains(parent) {
            continue;
        }
        let exists = raw_edges
            .iter()
            .any(|edge| edge.source == parent && edge.target == session.id);
        if !exists {
            raw_edges.push(ConversationEdge {
                id: format!("hierarchy-{parent}-{}", session.id),
                source: parent.to_owned(),
                target: session.id.clone(),
                label: session.ship_name.clone().unwrap_or_default(),
                active: session.status.is_live(),
                conversation_id: String::new(),
            });
        }
    }
}

/// Step one hop forward or backward along `walk_order`.
pub(crate) fn step_walk(
    order: &[String],
    current: Option<&str>,
    direction: WalkDirection,
) -> Option<String> {
    if order.is_empty() {
        return None;
    }
    let Some(current) = current else {
        return Some(order[0].clone());
    };
    let Some(pos) = order.iter().position(|id| id == current) else {
        return Some(order[0].clone());
    };
    let next_index = match direction {
        WalkDirection::Next => (pos + 1) % order.len(),
        WalkDirection::Previous => pos.checked_sub(1).unwrap_or(order.len() - 1),
    };
    Some(order[next_index].clone())
}

pub(crate) fn make_flow_node(session: &SessionRecord, placement: NodePlacement) -> FlowNode {
    let mut handles = Vec::new();
    if placement.has_target {
        handles.push(
            HandleDef::target(HandlePosition::Top)
                .id(HANDLE_IN)
                .connectable(false),
        );
    }
    if placement.has_source {
        handles.push(
            HandleDef::source(HandlePosition::Bottom)
                .id(HANDLE_OUT)
                .connectable(false),
        );
    }
    if placement.has_sub_source {
        handles.push(
            HandleDef::source(HandlePosition::Right)
                .id(HANDLE_SUB_OUT)
                .connectable(false),
        );
    }
    let mut node = FlowNode::new(session.id.clone(), placement.x, placement.y)
        .label(session.agent_name.clone())
        .node_type(session.role.node_type())
        .size(placement.width, placement.height)
        .handles(handles);
    node.card_style = CARD_STYLE;
    node.connectable = false;
    node.deletable = false;
    node.resizable = false;
    node
}

/// Build a slim single-line mini node for a sub-agent or nested sub-session.
/// When `has_children` is true, attaches a right-hand source handle so nested
/// sub-sessions can branch further right without assuming this is an end node.
pub(crate) fn make_mini_node(
    session: &SessionRecord,
    x: f32,
    y: f32,
    has_children: bool,
) -> FlowNode {
    let mut handles = vec![
        HandleDef::target(HandlePosition::Left)
            .id(HANDLE_SUB_IN)
            .connectable(false),
    ];
    if has_children {
        handles.push(
            HandleDef::source(HandlePosition::Right)
                .id(HANDLE_SUB_OUT)
                .connectable(false),
        );
    }
    let mut node = FlowNode::new(session.id.clone(), x, y)
        .label(session.agent_name.clone())
        .node_type(session.role.node_type())
        .size(mini_width_for(session.role), MINI_HEIGHT)
        .handles(handles);
    node.card_style = match session.role {
        AgentRole::Subsession => SUBSESSION_CARD_STYLE,
        AgentRole::RearAdmiral | AgentRole::Captain | AgentRole::Crew | AgentRole::Subagent => {
            SUBAGENT_CARD_STYLE
        }
    };
    node.connectable = false;
    node.deletable = false;
    node.resizable = false;
    node
}

fn visible_sessions<'a>(
    data: &'a FleetData,
    visible_ids: &BTreeSet<String>,
) -> Vec<&'a SessionRecord> {
    data.sessions
        .iter()
        .map(Arc::as_ref)
        .filter(|session| visible_ids.contains(&session.id))
        .collect()
}

fn resolve_thread_filter<'a>(data: &'a FleetData, scope: &GraphScope) -> Option<&'a str> {
    match scope {
        GraphScope::AllSessions => None,
        GraphScope::Thread(id) => find_conversation(data, id).map(|conv| conv.id.as_str()),
    }
}

fn selected_conversations<'a>(
    data: &'a FleetData,
    filter: AgeFilter,
    scope: &GraphScope,
) -> Vec<&'a ConversationThread> {
    match scope {
        GraphScope::AllSessions => visible_conversations(data, filter),
        GraphScope::Thread(id) => find_conversation(data, id).into_iter().collect(),
    }
}

fn collect_conversation_items(
    conversations: &[&ConversationThread],
) -> (BTreeSet<String>, Vec<ConversationEdge>) {
    let mut visible_ids = BTreeSet::new();
    let mut raw_edges = Vec::new();
    for conversation in conversations {
        for id in &conversation.participant_ids {
            visible_ids.insert(id.clone());
        }
        raw_edges.extend(conversation.edges.iter().cloned());
    }
    (visible_ids, raw_edges)
}
