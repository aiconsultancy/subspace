//! Emit positioned `gpui-flow` nodes and recursive rightward sub-agent /
//! nested sub-session mini-node trees from `TierGeometry`.

use gpui_flow::{FlowEdge, FlowNode};

use crate::layout::{
    EdgeColors, HALF, HORIZONTAL_GAP, MINI_HEIGHT, NODE_HEIGHT, NODE_WIDTH, NodePlacement,
    VERTICAL_GAP, make_flow_node, make_mini_node,
};
use crate::layout_edges::sub_edge;
use crate::layout_geometry::{
    MINI_GAP_X, MINI_GAP_Y, MiniForest, PlacedUnit, TierContext, compute_tier_geometry,
    measure_mini_forest,
};
use crate::model::AgentRole;
use crate::records::SessionRecord;

pub(crate) struct GraphAcc {
    pub nodes: Vec<FlowNode>,
    pub sub_edges: Vec<FlowEdge>,
    pub walk_order: Vec<String>,
}

pub(crate) fn place_fleet_tiers(
    sessions: &[&SessionRecord],
    ctx: TierContext<'_>,
) -> (Vec<FlowNode>, Vec<FlowEdge>, Vec<String>) {
    let admirals = filter_role(sessions, AgentRole::RearAdmiral);
    let captains = filter_role(sessions, AgentRole::Captain);
    let crew = filter_role(sessions, AgentRole::Crew);
    let geom = compute_tier_geometry(&captains, &crew, ctx);

    let mut acc = GraphAcc {
        nodes: Vec::new(),
        sub_edges: Vec::new(),
        walk_order: Vec::new(),
    };
    let admiral_extra_height = place_admirals(&admirals, geom.total_width, ctx, &mut acc);
    let (captain_y, crew_y) = tier_y_positions(
        !admirals.is_empty(),
        admiral_extra_height,
        geom.captain_extra_height,
    );
    emit_units(
        &geom.captains,
        captain_y,
        !admirals.is_empty(),
        ctx.colors,
        &mut acc,
    );
    emit_units(&geom.crew, crew_y, true, ctx.colors, &mut acc);
    (acc.nodes, acc.sub_edges, acc.walk_order)
}

/// Place all sibling and nested sub-agent / sub-session mini nodes branching
/// rightwards from `anchor` in depth-first pre-order.
pub(crate) fn place_mini_forest(
    forest: &MiniForest<'_>,
    anchor: (f32, f32),
    colors: EdgeColors,
    acc: &mut GraphAcc,
) {
    let planned = plan_mini_forest(forest, anchor);
    for item in planned {
        acc.nodes.push(make_mini_node(
            item.session,
            item.x,
            item.y,
            item.has_nested,
        ));
        acc.sub_edges
            .push(sub_edge(item.parent_id, item.session, colors));
        acc.walk_order.push(item.session.id.clone());
    }
}

struct PlannedMini<'a> {
    parent_id: &'a str,
    session: &'a SessionRecord,
    x: f32,
    y: f32,
    has_nested: bool,
}

fn plan_mini_forest<'a>(forest: &MiniForest<'a>, anchor: (f32, f32)) -> Vec<PlannedMini<'a>> {
    if forest.root_indices.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(forest.nodes.len());
    let mut stack: Vec<(usize, f32, f32)> = Vec::new();
    let mut cursor_y = anchor.1 - forest.total_height * HALF;
    let mut root_slots = Vec::with_capacity(forest.root_indices.len());
    for &idx in &forest.root_indices {
        root_slots.push((idx, anchor.0, cursor_y));
        cursor_y += forest.nodes[idx].subtree_height + MINI_GAP_Y;
    }
    stack.extend(root_slots.into_iter().rev());

    while let Some((idx, x, slot_top_y)) = stack.pop() {
        let node = &forest.nodes[idx];
        let node_y = slot_top_y + (node.subtree_height - MINI_HEIGHT) * HALF;
        out.push(PlannedMini {
            parent_id: node.parent_id,
            session: node.session,
            x,
            y: node_y,
            has_nested: !node.child_indices.is_empty(),
        });
        if node.child_indices.is_empty() {
            continue;
        }
        let child_x = x + node.own_width + MINI_GAP_X;
        let children_h: f32 = node
            .child_indices
            .iter()
            .map(|&ci| forest.nodes[ci].subtree_height)
            .sum::<f32>()
            + ((node.child_indices.len() - 1) as f32) * MINI_GAP_Y;
        let mut child_y = slot_top_y + (node.subtree_height - children_h) * HALF;
        let mut child_slots = Vec::with_capacity(node.child_indices.len());
        for &ci in &node.child_indices {
            child_slots.push((ci, child_x, child_y));
            child_y += forest.nodes[ci].subtree_height + MINI_GAP_Y;
        }
        stack.extend(child_slots.into_iter().rev());
    }
    out
}

fn tier_y_positions(
    has_admirals: bool,
    admiral_extra_height: f32,
    captain_extra_height: f32,
) -> (f32, f32) {
    let captain_y = if has_admirals {
        NODE_HEIGHT + admiral_extra_height + VERTICAL_GAP
    } else {
        0.0
    };
    let crew_y = captain_y + NODE_HEIGHT + captain_extra_height + VERTICAL_GAP;
    (captain_y, crew_y)
}

fn emit_units(
    units: &[PlacedUnit<'_>],
    tier_y: f32,
    has_target: bool,
    colors: EdgeColors,
    acc: &mut GraphAcc,
) {
    for unit in units {
        let placement = NodePlacement::fleet(
            unit.x,
            tier_y,
            has_target,
            unit.has_children,
            !unit.sub_forest.root_indices.is_empty(),
        );
        acc.nodes.push(make_flow_node(unit.session, placement));
        acc.walk_order.push(unit.session.id.clone());
        let anchor = (
            unit.x + NODE_WIDTH + MINI_GAP_X,
            tier_y + NODE_HEIGHT * HALF,
        );
        place_mini_forest(&unit.sub_forest, anchor, colors, acc);
    }
}

fn filter_role<'a>(sessions: &[&'a SessionRecord], role: AgentRole) -> Vec<&'a SessionRecord> {
    sessions
        .iter()
        .copied()
        .filter(|session| session.role == role)
        .collect()
}

fn place_admirals(
    admirals: &[&SessionRecord],
    total_width: f32,
    ctx: TierContext<'_>,
    acc: &mut GraphAcc,
) -> f32 {
    if admirals.is_empty() {
        return 0.0;
    }
    let forests: Vec<MiniForest<'_>> = admirals
        .iter()
        .map(|admiral| measure_mini_forest(admiral, ctx))
        .collect();
    let span: f32 = forests
        .iter()
        .map(|forest| NODE_WIDTH + forest.extra_width)
        .sum::<f32>()
        + ((admirals.len() - 1) as f32) * HORIZONTAL_GAP;
    let mut cursor_x = ((total_width - span) * HALF).max(0.0);
    let mut extra_height = 0.0_f32;
    for (admiral, forest) in admirals.iter().zip(&forests) {
        let has_subs = !forest.root_indices.is_empty();
        let placement = NodePlacement::fleet(cursor_x, 0.0, false, true, has_subs);
        acc.nodes.push(make_flow_node(admiral, placement));
        acc.walk_order.push(admiral.id.clone());
        if has_subs {
            let anchor = (cursor_x + NODE_WIDTH + MINI_GAP_X, NODE_HEIGHT * HALF);
            place_mini_forest(forest, anchor, ctx.colors, acc);
            extra_height = extra_height.max((forest.total_height - NODE_HEIGHT) * HALF);
        }
        cursor_x += NODE_WIDTH + forest.extra_width + HORIZONTAL_GAP;
    }
    extra_height
}
