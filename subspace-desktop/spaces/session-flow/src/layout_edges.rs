//! Styled `gpui-flow` edge construction, sub-agent / sub-session branch edges,
//! and conversation edge deduplication.

use std::collections::{BTreeSet, HashMap};

use gpui_flow::{EdgeType, FlowEdge};

use crate::layout::{EdgeColors, HANDLE_IN, HANDLE_OUT, HANDLE_SUB_IN, HANDLE_SUB_OUT};
use crate::model::AgentRole;
use crate::records::{ConversationEdge, SessionRecord};

const EDGE_CORNER_RADIUS: f32 = 12.0;
const LEAF_CORNER_RADIUS: f32 = 8.0;
const FLEET_EDGE_OFFSET: f32 = 24.0;
const LEAF_EDGE_OFFSET: f32 = 10.0;
const ACTIVE_STROKE_WIDTH: f32 = 2.4;
const SETTLED_STROKE_WIDTH: f32 = 1.6;
const LEAF_ACTIVE_STROKE_WIDTH: f32 = 2.0;
const LEAF_SETTLED_STROKE_WIDTH: f32 = 1.4;

/// Specification for building one styled `FlowEdge`.
pub(crate) struct EdgeSpec {
    pub id: String,
    pub source: String,
    pub target: String,
    pub source_handle: &'static str,
    pub target_handle: &'static str,
    pub label: Option<String>,
    pub color: u32,
    pub stroke_width: f32,
    pub corner_radius: f32,
    pub offset: f32,
    pub active: bool,
}

pub(crate) fn build_edge(spec: EdgeSpec) -> FlowEdge {
    let mut edge = FlowEdge::new(spec.id, spec.source, spec.target)
        .source_handle(spec.source_handle)
        .target_handle(spec.target_handle)
        .edge_type(EdgeType::SmoothStep {
            border_radius: spec.corner_radius,
            offset: spec.offset,
        })
        .color(spec.color)
        .stroke_width(spec.stroke_width);
    if let Some(label) = spec.label {
        edge = edge.label(label);
    }
    if spec.active {
        edge = edge.animated(true);
    }
    edge
}

/// Build a compact horizontal branch edge to a sub-agent or nested sub-session.
pub(crate) fn sub_edge(parent_id: &str, child: &SessionRecord, colors: EdgeColors) -> FlowEdge {
    let active = child.status.is_live();
    let color = if active {
        colors.active
    } else if child.role == AgentRole::Subsession {
        colors.subsession
    } else {
        colors.subagent
    };
    let stroke_width = if active {
        LEAF_ACTIVE_STROKE_WIDTH
    } else {
        LEAF_SETTLED_STROKE_WIDTH
    };
    build_edge(EdgeSpec {
        id: format!("sub-edge-{parent_id}-{}", child.id),
        source: parent_id.to_owned(),
        target: child.id.clone(),
        source_handle: HANDLE_SUB_OUT,
        target_handle: HANDLE_SUB_IN,
        label: None,
        color,
        stroke_width,
        corner_radius: LEAF_CORNER_RADIUS,
        offset: LEAF_EDGE_OFFSET,
        active,
    })
}

pub(crate) fn deduplicate_edges(
    raw_edges: Vec<ConversationEdge>,
    visible_ids: &BTreeSet<String>,
    colors: EdgeColors,
) -> Vec<FlowEdge> {
    let mut grouped: HashMap<(String, String), (Vec<String>, bool)> = HashMap::new();
    for edge in raw_edges {
        if !visible_ids.contains(&edge.source) || !visible_ids.contains(&edge.target) {
            continue;
        }
        let entry = grouped
            .entry((edge.source, edge.target))
            .or_insert_with(|| (Vec::new(), false));
        if !entry.0.contains(&edge.label) {
            entry.0.push(edge.label);
        }
        entry.1 = entry.1 || edge.active;
    }

    let mut pairs: Vec<_> = grouped.into_iter().collect();
    pairs.sort_by(|a, b| a.0.cmp(&b.0));

    pairs
        .into_iter()
        .map(|((source, target), (labels, active))| {
            let color = if active {
                colors.active
            } else {
                colors.settled
            };
            let stroke_width = if active {
                ACTIVE_STROKE_WIDTH
            } else {
                SETTLED_STROKE_WIDTH
            };
            build_edge(EdgeSpec {
                id: format!("e-{source}-{target}"),
                source,
                target,
                source_handle: HANDLE_OUT,
                target_handle: HANDLE_IN,
                label: Some(format_edge_label(&labels)),
                color,
                stroke_width,
                corner_radius: EDGE_CORNER_RADIUS,
                offset: FLEET_EDGE_OFFSET,
                active,
            })
        })
        .collect()
}

fn format_edge_label(labels: &[String]) -> String {
    if labels.len() == 1 {
        labels[0].clone()
    } else {
        format!("{} (+{})", labels[0], labels.len() - 1)
    }
}
