//! Focused single-parent sub-agent & nested sub-session view + layout unit tests.

use crate::layout::{
    BuiltGraph, EdgeColors, HALF, NODE_HEIGHT, NODE_WIDTH, NodePlacement, make_flow_node,
};
use crate::layout_geometry::{TierContext, measure_mini_forest};
use crate::layout_tiers::{GraphAcc, place_mini_forest};
use crate::records::FleetData;

const FOCUS_ROOT_GAP_X: f32 = 36.0;

/// Build a focused view showing `parent_id` and its recursive sub-agent /
/// nested sub-session tree branching rightwards.
pub(crate) fn build_subagent_graph(
    data: &FleetData,
    parent_id: &str,
    colors: EdgeColors,
) -> BuiltGraph {
    let Some(root) = data.find_session(parent_id) else {
        return BuiltGraph::default();
    };
    let ctx = TierContext {
        show_subagents: true,
        thread_filter: None,
        colors,
    };
    let forest = measure_mini_forest(root, ctx);
    let mut acc = GraphAcc {
        nodes: vec![make_flow_node(
            root,
            NodePlacement::fleet(0.0, 0.0, false, false, !forest.root_indices.is_empty()),
        )],
        sub_edges: Vec::new(),
        walk_order: vec![root.id.clone()],
    };
    let anchor = (NODE_WIDTH + FOCUS_ROOT_GAP_X, NODE_HEIGHT * HALF);
    place_mini_forest(&forest, anchor, colors, &mut acc);
    BuiltGraph {
        nodes: acc.nodes,
        edges: acc.sub_edges,
        walk_order: acc.walk_order,
    }
}

#[cfg(test)]
mod tests {
    use super::build_subagent_graph;
    use crate::demo::aurora_demo_fleet;
    use crate::layout::{EdgeColors, build_fleet_graph, step_walk};
    use crate::model::{AgeFilter, GraphScope, WalkDirection};

    const COLORS: EdgeColors = EdgeColors {
        active: 0x10b981,
        settled: 0x64748b,
        subagent: 0xa855f7,
        subsession: 0xf59e0b,
    };

    #[test]
    fn inline_subagents_and_nested_subsessions_toggle_on_and_off() {
        let fleet = aurora_demo_fleet();
        let with_subs = build_fleet_graph(
            &fleet,
            AgeFilter::OneHour,
            &GraphScope::AllSessions,
            true,
            COLORS,
        );
        let without_subs = build_fleet_graph(
            &fleet,
            AgeFilter::OneHour,
            &GraphScope::AllSessions,
            false,
            COLORS,
        );
        assert_eq!(without_subs.nodes.len(), 5);
        assert_eq!(with_subs.nodes.len(), 13);
        let bench = with_subs
            .nodes
            .iter()
            .find(|n| n.id.as_ref() == "sub-wren-bench")
            .expect("nested sub-session node should be placed on main graph");
        assert_eq!(bench.node_type.as_deref(), Some("subsession"));
        let miner = with_subs
            .nodes
            .iter()
            .find(|n| n.id.as_ref() == "sub-wren-sqlite")
            .expect("parent sub-agent node should be placed");
        assert!(bench.position.x > miner.position.x);
    }

    #[test]
    fn focusing_one_thread_isolates_its_participants_and_subagents() {
        let fleet = aurora_demo_fleet();
        let conv_11 = build_fleet_graph(
            &fleet,
            AgeFilter::All,
            &GraphScope::Thread("conv-11".to_owned()),
            true,
            COLORS,
        );
        let ids: Vec<&str> = conv_11.nodes.iter().map(|n| n.id.as_ref()).collect();
        assert_eq!(
            ids,
            vec![
                "admiral-vega",
                "captain-atlas",
                "crew-kestrel",
                "sub-kestrel-mig"
            ]
        );
        assert_eq!(conv_11.edges.len(), 3);
    }

    #[test]
    fn subagent_subview_builds_nested_subsession_tree_for_crew() {
        let fleet = aurora_demo_fleet();
        let tree = build_subagent_graph(&fleet, "crew-wren", COLORS);
        let ids: Vec<&str> = tree.nodes.iter().map(|n| n.id.as_ref()).collect();
        assert_eq!(
            ids,
            vec![
                "crew-wren",
                "sub-wren-sqlite",
                "sub-wren-bench",
                "sub-wren-tests"
            ]
        );
        assert_eq!(tree.edges.len(), 3);
    }

    #[test]
    fn walk_order_steps_forward_and_backward_with_wraparound() {
        let order = vec!["a".to_owned(), "b".to_owned(), "c".to_owned()];
        assert_eq!(
            step_walk(&order, Some("a"), WalkDirection::Next).as_deref(),
            Some("b")
        );
        assert_eq!(
            step_walk(&order, Some("c"), WalkDirection::Next).as_deref(),
            Some("a")
        );
        assert_eq!(
            step_walk(&order, Some("a"), WalkDirection::Previous).as_deref(),
            Some("c")
        );
    }
}
