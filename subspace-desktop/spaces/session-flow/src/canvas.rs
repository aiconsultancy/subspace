//! Interactive `gpui-flow` canvas entity bundle with zoom controls and minimap.

use gpui_flow::{
    BackgroundPattern, Controls, FlowEdge, FlowGraph, FlowNode, FlowState, Minimap, Viewport,
};
use gpui_kit::{
    App, AppContext as _, Context, Div, Entity, ParentElement as _, Styled as _, Subscription,
    WeakEntity, div, px,
};

use crate::SessionFlow;
use crate::layout::BuiltGraph;
use crate::{card, card_toolbar, theme};

const DEFAULT_FIT_WIDTH: f32 = 960.0;
const DEFAULT_FIT_HEIGHT: f32 = 620.0;
const DEFAULT_FIT_PADDING: f32 = 56.0;
const MIN_ZOOM: f32 = 0.25;
const HALF: f32 = 0.5;
const PERCENT_SCALE: f32 = 100.0;
const OVERLAY_INSET_PX: f32 = 14.0;

/// Primary fleet canvas and dedicated sub-agent sub-view canvas with observers.
pub(crate) struct Canvases {
    pub graph: FlowCanvas,
    pub subagents: FlowCanvas,
    _graph_obs: Subscription,
    _subagents_obs: Subscription,
}

impl Canvases {
    pub(crate) fn new(
        built: BuiltGraph,
        initial_selected: Option<&str>,
        cx: &mut Context<SessionFlow>,
    ) -> Self {
        let weak = cx.entity().downgrade();
        let graph = FlowCanvas::new(built.nodes, built.edges, initial_selected, weak.clone(), cx);
        let subagents = FlowCanvas::new(Vec::new(), Vec::new(), None, weak, cx);
        let graph_obs = cx.observe(&graph.state, |this, _, cx| {
            this.sync_selection_from_canvas(false, cx);
        });
        let subagents_obs = cx.observe(&subagents.state, |this, _, cx| {
            this.sync_selection_from_canvas(true, cx);
        });
        Self {
            graph,
            subagents,
            _graph_obs: graph_obs,
            _subagents_obs: subagents_obs,
        }
    }

    pub(crate) fn fit_pending(&mut self, cx: &mut App) {
        self.graph.fit_if_pending(cx);
        self.subagents.fit_if_pending(cx);
    }
}

/// One interactive `gpui-flow` canvas with its own state, zoom controls, and minimap.
pub(crate) struct FlowCanvas {
    pub state: Entity<FlowState>,
    pub flow: Entity<FlowGraph>,
    pub controls: Entity<Controls>,
    pub minimap: Entity<Minimap>,
    needs_fit: bool,
}

impl FlowCanvas {
    pub(crate) fn new(
        nodes: Vec<FlowNode>,
        edges: Vec<FlowEdge>,
        selected: Option<&str>,
        weak: WeakEntity<SessionFlow>,
        cx: &mut Context<SessionFlow>,
    ) -> Self {
        let has_nodes = !nodes.is_empty();
        let state = cx.new(|_| {
            let mut flow_state = FlowState::new(nodes, edges);
            flow_state.min_zoom = MIN_ZOOM;
            if let Some(target) = selected {
                for node in &mut flow_state.nodes {
                    node.selected = node.id.as_ref() == target;
                }
            }
            flow_state.fit_view(DEFAULT_FIT_PADDING, DEFAULT_FIT_WIDTH, DEFAULT_FIT_HEIGHT);
            flow_state
        });
        let card_weak = weak.clone();
        let toolbar_weak = weak;
        let flow = cx.new(|cx| {
            FlowGraph::new(state.clone(), cx)
                .bg_pattern(BackgroundPattern::Dots)
                .card_nodes()
                .quiet_ports()
                .default_renderer(move |node, _window, cx| {
                    card::render_session_card(node, &card_weak, cx)
                })
                .node_toolbar(move |node, _state, _window, cx| {
                    card_toolbar::render_node_toolbar(node, &toolbar_weak, cx)
                })
        });
        let controls = cx.new(|_| {
            Controls::new(state.clone()).container_size(DEFAULT_FIT_WIDTH, DEFAULT_FIT_HEIGHT)
        });
        let minimap = cx.new(|_| {
            Minimap::new(state.clone()).container_bounds(DEFAULT_FIT_WIDTH, DEFAULT_FIT_HEIGHT)
        });
        Self {
            state,
            flow,
            controls,
            minimap,
            needs_fit: has_nodes,
        }
    }

    pub(crate) fn fit_if_pending(&mut self, cx: &mut App) {
        if !self.needs_fit {
            return;
        }
        let Some((width, height)) = self.state.read(cx).canvas_size() else {
            return;
        };
        self.needs_fit = false;
        self.state.update(cx, |state, cx| {
            state.fit_view(DEFAULT_FIT_PADDING, width, height);
            cx.notify();
        });
    }

    pub(crate) fn set_graph(
        &mut self,
        nodes: Vec<FlowNode>,
        edges: Vec<FlowEdge>,
        selected: Option<&str>,
        cx: &mut App,
    ) {
        let has_nodes = !nodes.is_empty();
        let known_size = self.state.read(cx).canvas_size();
        self.needs_fit = has_nodes && known_size.is_none();
        self.state.update(cx, |state, cx| {
            let (width, height) = known_size.unwrap_or((DEFAULT_FIT_WIDTH, DEFAULT_FIT_HEIGHT));
            state.open_document(nodes, edges, Viewport::default());
            if let Some(target) = selected {
                for node in &mut state.nodes {
                    node.selected = node.id.as_ref() == target;
                }
            }
            state.fit_view(DEFAULT_FIT_PADDING, width, height);
            cx.notify();
        });
    }

    pub(crate) fn select_without_pan(&self, node_id: &str, cx: &mut App) {
        self.state.update(cx, |state, cx| {
            for node in &mut state.nodes {
                node.selected = node.id.as_ref() == node_id;
            }
            cx.notify();
        });
    }

    pub(crate) fn select_and_center(&self, node_id: &str, cx: &mut App) {
        self.state.update(cx, |state, cx| {
            let mut target_center = None;
            for node in &mut state.nodes {
                let is_target = node.id.as_ref() == node_id;
                node.selected = is_target;
                if is_target {
                    let (w, h) = node.dimensions();
                    target_center = Some((node.position.x + w * HALF, node.position.y + h * HALF));
                }
            }
            if let Some((cx_pos, cy_pos)) = target_center {
                let (width, height) = state
                    .canvas_size()
                    .unwrap_or((DEFAULT_FIT_WIDTH, DEFAULT_FIT_HEIGHT));
                state.set_center(cx_pos, cy_pos, width, height);
            }
            cx.notify();
        });
    }

    pub(crate) fn fit(&self, cx: &mut App) {
        self.state.update(cx, |state, cx| {
            let (width, height) = state
                .canvas_size()
                .unwrap_or((DEFAULT_FIT_WIDTH, DEFAULT_FIT_HEIGHT));
            state.fit_view(DEFAULT_FIT_PADDING, width, height);
            cx.notify();
        });
    }

    pub(crate) fn selected_node_id(&self, cx: &App) -> Option<String> {
        self.state
            .read(cx)
            .nodes
            .iter()
            .find(|node| node.selected)
            .map(|node| node.id.to_string())
    }

    pub(crate) fn summary_counts(&self, cx: &App) -> (usize, usize, i32) {
        let state = self.state.read(cx);
        let zoom = (state.viewport.zoom * PERCENT_SCALE).round() as i32;
        (state.nodes.len(), state.edges.len(), zoom)
    }

    pub(crate) fn render(&self, cx: &mut App) -> Div {
        let tokens = theme::sync_flow_theme(&self.flow, &self.controls, &self.minimap, cx);
        div()
            .relative()
            .flex_1()
            .size_full()
            .min_w_0()
            .min_h_0()
            .overflow_hidden()
            .bg(tokens.bg)
            .child(self.flow.clone())
            .child(
                div()
                    .absolute()
                    .bottom(px(OVERLAY_INSET_PX))
                    .left(px(OVERLAY_INSET_PX))
                    .child(self.controls.clone()),
            )
            .child(
                div()
                    .absolute()
                    .bottom(px(OVERLAY_INSET_PX))
                    .right(px(OVERLAY_INSET_PX))
                    .child(self.minimap.clone()),
            )
    }
}
