//! Session Flow: a strictly read-only Space rendering fleet sessions and
//! IRC/Slack/Teams threads as a `gpui-flow` hierarchy (Rear Admiral → Captains
//! → Crew + inline slim sub-agent & nested sub-session mini nodes), with
//! durable Stargate transcripts, file diffs, and live SSE streaming.

mod canvas;
mod card;
mod card_toolbar;
mod demo;
mod demo_conversations;
mod demo_crew_api;
mod demo_crew_desktop;
mod demo_officers;
mod diff_runs;
mod docks;
mod inspector;
mod inspector_rows;
mod inspector_summary;
mod keys;
mod layout;
mod layout_edges;
mod layout_geometry;
mod layout_subagents;
mod layout_tiers;
mod live;
mod live_activity;
mod live_details;
mod live_fetch;
mod live_snapshot;
mod live_state;
mod live_sync;
mod live_transcript;
mod live_watch;
mod model;
mod navigator;
mod records;
mod source_thread;
mod state;
mod theme;
mod toolbar;
mod transcript;
mod transcript_diff;
mod transcript_items;
mod transcript_tools;
mod view;

#[cfg(test)]
mod tests;

use std::sync::Arc;
use std::time::Duration;

use gpui_kit::{
    App, Context, Entity, EventEmitter, FocusHandle, Focusable, SharedString, Task, Window,
};
use subspace_client_fleet::FleetApi;
use subspace_client_fleet::navigation::OpenSessionFlowThread;
use subspace_framework::dashboard::contracts::{BoardContracts, Declaration};
use subspace_framework::dashboard::settings::BoardSettings;
use subspace_framework::dashboard::workspace::{SpaceDock, SpaceDocks};
use subspace_framework::dashboard::{
    BoardArtwork, Dashboard, DashboardEvent, KeyHelp, ReturnPoint, Tokens,
};

use crate::canvas::Canvases;
use crate::docks::Docks;
use crate::live_state::LiveFleetState;
use crate::model::{
    ActiveTab, AgeFilter, FleetSource, GraphScope, StreamState, TranscriptDetail, WalkDirection,
};
use crate::records::{
    ConversationThread, FleetData, SessionRecord, find_conversation, find_thread_by_ref,
    visible_conversations,
};
use crate::source_thread::decode_percent;
use crate::state::{FlowRoute, FlowViewState, NavOrigin, parse_route};

const ICON_PATH: &str = "icons/session-flow.svg";
const STREAM_INTERVAL_MS: u64 = 1_800;

/// The read-only Session Flow Space.
pub struct SessionFlow {
    focus: FocusHandle,
    view: FlowViewState,
    demo_data: FleetData,
    empty_live_data: FleetData,
    live: LiveFleetState,
    canvases: Canvases,
    stream_task: Option<Task<()>>,
}

impl EventEmitter<DashboardEvent> for SessionFlow {}

impl Focusable for SessionFlow {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl SessionFlow {
    pub(crate) fn active_fleet(&self) -> &FleetData {
        match (&self.view.selected_source, &self.live.data) {
            (FleetSource::LiveFleet { .. }, Some(live)) => live,
            (FleetSource::LiveFleet { .. }, None) => &self.empty_live_data,
            (FleetSource::Demo, _) => &self.demo_data,
        }
    }

    pub(crate) fn active_thread(&self) -> Option<&ConversationThread> {
        match &self.view.scope {
            GraphScope::AllSessions => None,
            GraphScope::Thread(id) => find_conversation(self.active_fleet(), id),
        }
    }

    pub(crate) fn selected_session_arc(&self) -> Option<Arc<SessionRecord>> {
        let id = self.view.selected_id.as_deref()?;
        self.active_fleet().find_session_arc(id)
    }

    pub(crate) fn is_subagents_root(&self, id: &str) -> bool {
        self.view.active_tab == ActiveTab::Subagents
            && self.view.subagents_parent_id.as_deref() == Some(id)
    }

    pub(crate) fn current_scope_title(&self) -> String {
        match &self.view.scope {
            GraphScope::AllSessions => {
                format!("All sessions ({})", self.view.age_filter.label())
            }
            GraphScope::Thread(id) => find_conversation(self.active_fleet(), id)
                .map(|c| format!("{} · {}", c.thread_ref.display_badge(), c.title))
                .unwrap_or_else(|| "Thread".to_owned()),
        }
    }

    pub(crate) fn current_origin_label(&self) -> String {
        match self.view.active_tab {
            ActiveTab::Graph => self.current_scope_title(),
            ActiveTab::Subagents => self
                .view
                .subagents_parent_id
                .as_deref()
                .and_then(|id| self.active_fleet().find_session(id))
                .map(|s| format!("Sub-agents · {}", s.agent_name))
                .unwrap_or_else(|| "Sub-agents".to_owned()),
            ActiveTab::Transcript => self
                .view
                .transcript_session_id
                .as_deref()
                .and_then(|id| self.active_fleet().find_session(id))
                .map(|s| s.agent_name.clone())
                .unwrap_or_else(|| "Transcript".to_owned()),
        }
    }

    pub(crate) fn toggle_dock_visibility(&mut self, dock: SpaceDock, cx: &mut Context<Self>) {
        self.view.docks.toggle(dock, cx);
        cx.notify();
    }

    pub(crate) fn toggle_sidebar_summary(&mut self, cx: &mut Context<Self>) {
        self.view.docks.toggle_sidebar_summary(cx);
        if self.view.docks.sidebar_summary && !self.view.docks.inspector {
            self.view.docks.set_inspector(true, cx);
        }
        live_details::ensure(self, cx);
        cx.notify();
    }

    pub(crate) fn set_sidebar_summary(&mut self, enabled: bool, cx: &mut Context<Self>) {
        self.view.docks.set_sidebar_summary(enabled, cx);
        if enabled && !self.view.docks.inspector {
            self.view.docks.set_inspector(true, cx);
        }
        live_details::ensure(self, cx);
        cx.notify();
    }

    pub(crate) fn select_fleet_source(&mut self, source: FleetSource, cx: &mut Context<Self>) {
        if self.view.selected_source == source {
            return;
        }
        self.view.reset_for_source(source.clone());
        self.live.follow = None;
        if let FleetSource::LiveFleet { fleet_id } = source {
            self.stream_task = None;
            live_sync::follow(self, &fleet_id, cx);
        } else {
            self.live.data = None;
            self.live.clear_live_session_state();
            self.canvases
                .subagents
                .set_graph(Vec::new(), Vec::new(), None, cx);
            self.rebuild_main_graph(cx);
            self.start_demo_stream(cx);
        }
        cx.notify();
    }

    pub(crate) fn select_scope(&mut self, scope: GraphScope, cx: &mut Context<Self>) {
        if self.view.scope != scope || self.view.active_tab != ActiveTab::Graph {
            let label = self.current_origin_label();
            self.view.push_origin(label);
        }
        self.view.set_scope(scope);
        self.rebuild_main_graph(cx);
        live_details::ensure(self, cx);
        cx.notify();
    }

    pub(crate) fn set_age_filter(&mut self, filter: AgeFilter, cx: &mut Context<Self>) {
        if self.view.age_filter == filter {
            return;
        }
        self.view.age_filter = filter;
        if let GraphScope::Thread(id) = &self.view.scope
            && !visible_conversations(self.active_fleet(), filter)
                .iter()
                .any(|c| &c.id == id)
        {
            self.view.set_scope(GraphScope::AllSessions);
        }
        if let FleetSource::LiveFleet { .. } = &self.view.selected_source {
            live_sync::reload(self, cx);
        }
        self.rebuild_main_graph(cx);
        cx.notify();
    }

    pub(crate) fn toggle_subagents_overlay(&mut self, cx: &mut Context<Self>) {
        self.view.show_subagents = !self.view.show_subagents;
        self.rebuild_main_graph(cx);
        cx.notify();
    }

    pub(crate) fn open_subagents(
        &mut self,
        parent_id: &str,
        window: Option<&mut Window>,
        cx: &mut Context<Self>,
    ) {
        let colors = theme::edge_colors(&Tokens::current(cx));
        let built = layout_subagents::build_subagent_graph(self.active_fleet(), parent_id, colors);
        if built.nodes.is_empty() {
            return;
        }
        let label = self.current_origin_label();
        self.view.push_origin(label);
        self.view.subagents_parent_id = Some(parent_id.to_owned());
        self.view.subagent_walk_order = built.walk_order;
        self.view.selected_id = Some(parent_id.to_owned());
        self.canvases
            .subagents
            .set_graph(built.nodes, built.edges, Some(parent_id), cx);
        self.view.active_tab = ActiveTab::Subagents;
        if let Some(win) = window {
            win.focus(&self.focus, cx);
        }
        cx.notify();
    }

    pub(crate) fn open_node_on_double_click(
        &mut self,
        session_id: &str,
        window: Option<&mut Window>,
        cx: &mut Context<Self>,
    ) {
        if self.view.docks.sidebar_summary {
            self.open_transcript(session_id, window, cx);
        } else {
            self.open_summary(session_id, window, cx);
        }
    }

    pub(crate) fn open_summary(
        &mut self,
        session_id: &str,
        window: Option<&mut Window>,
        cx: &mut Context<Self>,
    ) {
        self.open_transcript_with_detail(session_id, Some(TranscriptDetail::Summary), window, cx);
    }

    pub(crate) fn open_transcript(
        &mut self,
        session_id: &str,
        window: Option<&mut Window>,
        cx: &mut Context<Self>,
    ) {
        let detail = if self.view.transcript_detail == TranscriptDetail::Summary {
            Some(TranscriptDetail::Everything)
        } else {
            None
        };
        self.open_transcript_with_detail(session_id, detail, window, cx);
    }

    pub(crate) fn open_selected_transcript(
        &mut self,
        detail: Option<TranscriptDetail>,
        window: Option<&mut Window>,
        cx: &mut Context<Self>,
    ) {
        if self.view.active_tab == ActiveTab::Transcript {
            return;
        }
        let Some(id) = self.view.selected_id.clone() else {
            return;
        };
        self.open_transcript_with_detail(&id, detail, window, cx);
    }

    pub(crate) fn trigger_quick_summary(
        &mut self,
        window: Option<&mut Window>,
        cx: &mut Context<Self>,
    ) {
        if self.view.active_tab == ActiveTab::Transcript {
            self.set_transcript_detail(TranscriptDetail::Summary, cx);
        } else {
            self.open_selected_transcript(Some(TranscriptDetail::Summary), window, cx);
        }
    }

    fn open_transcript_with_detail(
        &mut self,
        session_id: &str,
        detail: Option<TranscriptDetail>,
        window: Option<&mut Window>,
        cx: &mut Context<Self>,
    ) {
        if self.active_fleet().find_session(session_id).is_none() {
            return;
        }
        let same_transcript = self.view.active_tab == ActiveTab::Transcript
            && self.view.transcript_session_id.as_deref() == Some(session_id);
        if !same_transcript {
            let label = self.current_origin_label();
            self.view.push_origin(label);
        }
        self.view.selected_id = Some(session_id.to_owned());
        self.view.transcript_session_id = Some(session_id.to_owned());
        self.view.active_tab = ActiveTab::Transcript;
        if let Some(level) = detail {
            self.view.transcript_detail = level;
        }
        live_details::ensure(self, cx);
        if let Some(win) = window {
            win.focus(&self.focus, cx);
        }
        cx.notify();
    }

    pub(crate) fn go_back(&mut self, window: Option<&mut Window>, cx: &mut Context<Self>) {
        let prev_scope = self.view.scope.clone();
        if let Some(origin) = self.view.pop_origin() {
            let scope_changed = prev_scope != origin.scope;
            self.restore_origin(&origin, scope_changed, window, cx);
        } else {
            self.fallback_back(window, cx);
        }
    }

    fn restore_origin(
        &mut self,
        origin: &NavOrigin,
        scope_changed: bool,
        window: Option<&mut Window>,
        cx: &mut Context<Self>,
    ) {
        if scope_changed {
            self.rebuild_main_graph(cx);
        }
        if let Some(sel) = origin.selected_id() {
            match origin.tab() {
                ActiveTab::Graph => self.canvases.graph.select_without_pan(sel, cx),
                ActiveTab::Subagents => self.canvases.subagents.select_without_pan(sel, cx),
                ActiveTab::Transcript => {}
            }
        }
        if let Some(win) = window {
            win.focus(&self.focus, cx);
        }
        cx.notify();
    }

    fn fallback_back(&mut self, window: Option<&mut Window>, cx: &mut Context<Self>) {
        match self.view.active_tab {
            ActiveTab::Transcript => self.view.close_transcript(),
            ActiveTab::Subagents => self.view.close_subagents(),
            ActiveTab::Graph => {
                if let Some(origin) = self.view.external_origin.take() {
                    cx.emit(DashboardEvent::Return(origin));
                    return;
                }
                if let GraphScope::Thread(_) = &self.view.scope {
                    self.view.set_scope(GraphScope::AllSessions);
                    self.rebuild_main_graph(cx);
                }
            }
        }
        if let Some(win) = window {
            win.focus(&self.focus, cx);
        }
        cx.notify();
    }

    pub(crate) fn close_subagents_tab(&mut self, cx: &mut Context<Self>) {
        self.view.close_subagents();
        cx.notify();
    }

    pub(crate) fn close_transcript_tab(&mut self, cx: &mut Context<Self>) {
        self.view.close_transcript();
        live_details::ensure(self, cx);
        cx.notify();
    }

    pub(crate) fn select_tab(&mut self, index: usize, cx: &mut Context<Self>) {
        self.view.select_tab_index(index);
        live_details::ensure(self, cx);
        cx.notify();
    }

    pub(crate) fn walk_hop(&mut self, direction: WalkDirection, cx: &mut Context<Self>) {
        let order = self.view.active_walk_order();
        let Some(target) = layout::step_walk(order, self.view.selected_id.as_deref(), direction)
        else {
            return;
        };
        self.view.selected_id = Some(target.clone());
        match self.view.active_tab {
            ActiveTab::Subagents => self.canvases.subagents.select_and_center(&target, cx),
            ActiveTab::Graph => self.canvases.graph.select_and_center(&target, cx),
            ActiveTab::Transcript => {
                self.view.transcript_session_id = Some(target.clone());
                self.canvases.graph.select_without_pan(&target, cx);
            }
        }
        live_details::ensure(self, cx);
        cx.notify();
    }

    pub(crate) fn focus_node(
        &mut self,
        node_id: &str,
        window: Option<&mut Window>,
        cx: &mut Context<Self>,
    ) {
        if self.view.active_tab == ActiveTab::Transcript {
            self.open_transcript_with_detail(node_id, None, window, cx);
            return;
        }
        self.view.selected_id = Some(node_id.to_owned());
        match self.view.active_tab {
            ActiveTab::Subagents => self.canvases.subagents.select_and_center(node_id, cx),
            ActiveTab::Graph => self.canvases.graph.select_and_center(node_id, cx),
            ActiveTab::Transcript => {}
        }
        live_details::ensure(self, cx);
        cx.notify();
    }

    pub(crate) fn fit_active_canvas(&mut self, cx: &mut Context<Self>) {
        match self.view.active_tab {
            ActiveTab::Subagents => self.canvases.subagents.fit(cx),
            ActiveTab::Graph | ActiveTab::Transcript => self.canvases.graph.fit(cx),
        }
        cx.notify();
    }

    pub(crate) fn set_transcript_detail(
        &mut self,
        detail: TranscriptDetail,
        cx: &mut Context<Self>,
    ) {
        if self.view.transcript_detail == detail {
            return;
        }
        self.view.transcript_detail = detail;
        cx.notify();
    }

    pub(crate) fn toggle_transcript_scope(&mut self, cx: &mut Context<Self>) {
        self.view.transcript_scope = self.view.transcript_scope.toggle();
        cx.notify();
    }

    pub(crate) fn toggle_stream(&mut self, cx: &mut Context<Self>) {
        self.view.stream_state = self.view.stream_state.toggle();
        match self.view.stream_state {
            StreamState::Live => self.start_demo_stream(cx),
            StreamState::Paused => {
                self.stream_task = None;
            }
        }
        cx.notify();
    }

    pub(crate) fn sync_selection_from_canvas(&mut self, is_subagent: bool, cx: &mut Context<Self>) {
        let active_matches = match self.view.active_tab {
            ActiveTab::Subagents => is_subagent,
            ActiveTab::Graph => !is_subagent,
            ActiveTab::Transcript => false,
        };
        if !active_matches {
            return;
        }
        let canvas = if is_subagent {
            &self.canvases.subagents
        } else {
            &self.canvases.graph
        };
        if let Some(node_id) = canvas.selected_node_id(cx)
            && self.view.selected_id.as_deref() != Some(node_id.as_str())
        {
            self.view.selected_id = Some(node_id);
            live_details::ensure(self, cx);
            cx.notify();
        }
    }

    pub(crate) fn rebuild_main_graph(&mut self, cx: &mut Context<Self>) {
        let colors = theme::edge_colors(&Tokens::current(cx));
        let built = layout::build_fleet_graph(
            self.active_fleet(),
            self.view.age_filter,
            &self.view.scope,
            self.view.show_subagents,
            colors,
        );
        self.view.walk_order = built.walk_order;
        let selected = self
            .view
            .selected_id
            .as_deref()
            .filter(|id| self.view.walk_order.iter().any(|known| known == id))
            .map(str::to_owned)
            .or_else(|| self.view.walk_order.first().cloned());
        self.view.selected_id = selected.clone();
        self.canvases
            .graph
            .set_graph(built.nodes, built.edges, selected.as_deref(), cx);
    }

    pub(crate) fn start_demo_stream(&mut self, cx: &mut Context<Self>) {
        if self.view.selected_source != FleetSource::Demo
            || self.view.stream_state != StreamState::Live
        {
            return;
        }
        self.stream_task = Some(cx.spawn(async move |weak, cx| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(STREAM_INTERVAL_MS))
                    .await;
                let keep_going = weak.update(cx, |this, cx| {
                    if this.view.selected_source != FleetSource::Demo
                        || this.view.stream_state != StreamState::Live
                    {
                        return false;
                    }
                    let tick = this.view.stream_ticks;
                    this.view.stream_ticks = this.view.stream_ticks.wrapping_add(1);
                    let _ = demo::apply_stream_tick(&mut this.demo_data, tick);
                    this.canvases.graph.flow.update(cx, |_, cx| cx.notify());
                    this.canvases.subagents.flow.update(cx, |_, cx| cx.notify());
                    cx.notify();
                    true
                });
                if !matches_true(keep_going) {
                    break;
                }
            }
        }));
    }
}

fn matches_true(result: gpui_kit::Result<bool>) -> bool {
    match result {
        Ok(true) => true,
        Ok(false) | Err(_) => false,
    }
}

fn attach_fleet_api(cx: &mut App) -> Option<Entity<FleetApi>> {
    #[cfg(not(test))]
    {
        Some(FleetApi::shared(cx))
    }
    #[cfg(test)]
    {
        FleetApi::current(cx)
    }
}

impl Dashboard for SessionFlow {
    const ID: &'static str = "session-flow";
    const TITLE: &'static str = "Session Flow";
    const ICON: Option<&'static str> = Some(ICON_PATH);
    const ARTWORK: BoardArtwork =
        BoardArtwork::new(&[(ICON_PATH, include_bytes!("../assets/session-flow.svg"))])
            .with_order(15);
    const HELP_MARKDOWN: &'static str = include_str!("../help.md");

    fn settings() -> BoardSettings {
        BoardSettings {
            description: "Read-only fleet session and thread flow graph built with gpui-flow. Visualises Rear Admiral, Captains, Crew, slim sub-agent and nested sub-session nodes, durable transcripts, file diffs, and live streaming.",
            ..Default::default()
        }
    }

    fn contracts() -> BoardContracts {
        const CONTRACTS: BoardContracts =
            BoardContracts::new(&[Declaration::responds::<OpenSessionFlowThread>()]);
        CONTRACTS
    }

    fn new(_window: &mut Window, cx: &mut Context<Self>) -> Self {
        let demo_data = demo::aurora_demo_fleet();
        let colors = theme::edge_colors(&Tokens::current(cx));
        let built = layout::build_fleet_graph(
            &demo_data,
            AgeFilter::TwentyFourHours,
            &GraphScope::AllSessions,
            true,
            colors,
        );
        let view = FlowViewState::new(Docks::load(cx), built.walk_order.clone());
        let canvases = Canvases::new(built, view.selected_id.as_deref(), cx);

        let api = attach_fleet_api(cx);
        let obs = api.as_ref().map(|entity| {
            cx.observe(entity, |this, _, cx| {
                live_sync::refresh(this, cx);
            })
        });
        let live = LiveFleetState::new(api, obs);

        let mut board = Self {
            focus: cx.focus_handle(),
            view,
            demo_data,
            empty_live_data: live_snapshot::empty_live_fleet("", "Fleet", "Connecting…"),
            live,
            canvases,
            stream_task: None,
        };
        live_sync::refresh(&mut board, cx);
        if board.view.selected_source == FleetSource::Demo {
            board.start_demo_stream(cx);
        }
        board
    }

    fn bind_keys(cx: &mut App) {
        keys::bind(cx);
    }

    fn keys(&self) -> &'static [KeyHelp] {
        keys::HELP
    }

    fn reload(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        live_sync::reload(self, cx);
        live_sync::refresh(self, cx);
        self.rebuild_main_graph(cx);
        cx.notify();
    }

    fn arrived_from(&mut self, from: Option<ReturnPoint>, _cx: &mut Context<Self>) {
        self.view.external_origin = from;
    }

    fn open_link(&mut self, url: &str, cx: &mut Context<Self>) -> bool {
        if let Some(request) = OpenSessionFlowThread::parse(url) {
            return live_fetch::open_thread(self, request, cx);
        }
        let Some(route) = parse_route(url) else {
            return false;
        };
        match route {
            FlowRoute::Thread(id) => {
                let resolved = find_conversation(self.active_fleet(), id)
                    .map(|conv| conv.id.clone())
                    .unwrap_or_else(|| id.to_owned());
                self.select_scope(GraphScope::Thread(resolved), cx);
            }
            FlowRoute::ThreadRef {
                scheme,
                channel,
                root_id,
            } => {
                let Some(decoded_channel) = decode_percent(channel) else {
                    return false;
                };
                let Some(decoded_root) = decode_percent(root_id) else {
                    return false;
                };
                let Some(found) = find_thread_by_ref(
                    self.active_fleet(),
                    scheme,
                    &decoded_channel,
                    &decoded_root,
                )
                .map(|conv| conv.id.clone()) else {
                    return false;
                };
                self.select_scope(GraphScope::Thread(found), cx);
            }
            FlowRoute::Subagents(id) => self.open_subagents(id, None, cx),
            FlowRoute::Transcript(id) => self.open_transcript(id, None, cx),
            FlowRoute::Summary(id) => self.open_summary(id, None, cx),
            FlowRoute::Detail(level) => self.set_transcript_detail(level, cx),
            FlowRoute::SidebarSummary(enabled) => self.set_sidebar_summary(enabled, cx),
            FlowRoute::Focus(id) => self.focus_node(id, None, cx),
        }
        true
    }

    fn docks(&self, _cx: &App) -> SpaceDocks {
        self.view.docks.space_docks()
    }

    fn toggle_dock(&mut self, dock: SpaceDock, _window: &mut Window, cx: &mut Context<Self>) {
        self.toggle_dock_visibility(dock, cx);
    }

    fn status(&self, cx: &App) -> Option<SharedString> {
        let fleet = self.active_fleet();
        let streaming = fleet.streaming_count();
        let (nodes, edges, zoom) = match self.view.active_tab {
            ActiveTab::Subagents => self.canvases.subagents.summary_counts(cx),
            ActiveTab::Graph | ActiveTab::Transcript => self.canvases.graph.summary_counts(cx),
        };
        let stream_label = match self.view.stream_state {
            StreamState::Live => format!("{streaming} streaming"),
            StreamState::Paused => "stream paused".to_owned(),
        };
        Some(
            format!(
                "{} · {} · {nodes} nodes · {edges} edges · {stream_label} · {zoom}% · Read-only",
                fleet.fleet_name, fleet.source_note,
            )
            .into(),
        )
    }
}
