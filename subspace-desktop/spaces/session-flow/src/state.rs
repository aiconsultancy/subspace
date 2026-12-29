//! Pure UI state transitions, navigation history, and internal URL routing for Session Flow.

use subspace_framework::dashboard::ReturnPoint;

use crate::docks::Docks;
use crate::model::{
    ActiveTab, AgeFilter, FleetSource, GraphScope, StreamState, TranscriptDetail, TranscriptScope,
};

const MAX_NAV_HISTORY: usize = 32;

/// View state captured before a jump so `Escape` / Back restores it directly.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum OriginView {
    Graph {
        selected_id: Option<String>,
    },
    Subagents {
        parent_id: String,
        selected_id: Option<String>,
    },
    Transcript {
        session_id: String,
        subagents_parent_id: Option<String>,
    },
}

/// Snapshot of where the user navigated from so `Escape` / Back returns there directly.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct NavOrigin {
    pub view: OriginView,
    pub scope: GraphScope,
    pub transcript_detail: TranscriptDetail,
    pub label: String,
}

impl NavOrigin {
    pub(crate) fn tab(&self) -> ActiveTab {
        match &self.view {
            OriginView::Graph { .. } => ActiveTab::Graph,
            OriginView::Subagents { .. } => ActiveTab::Subagents,
            OriginView::Transcript { .. } => ActiveTab::Transcript,
        }
    }

    pub(crate) fn selected_id(&self) -> Option<&str> {
        match &self.view {
            OriginView::Graph { selected_id } | OriginView::Subagents { selected_id, .. } => {
                selected_id.as_deref()
            }
            OriginView::Transcript { session_id, .. } => Some(session_id.as_str()),
        }
    }
}

/// Active selection, tab, filter, stream, and navigation history state for `SessionFlow`.
pub(crate) struct FlowViewState {
    pub docks: Docks,
    pub selected_source: FleetSource,
    pub scope: GraphScope,
    pub age_filter: AgeFilter,
    pub show_subagents: bool,
    pub active_tab: ActiveTab,
    pub selected_id: Option<String>,
    pub subagents_parent_id: Option<String>,
    pub transcript_session_id: Option<String>,
    pub transcript_detail: TranscriptDetail,
    pub transcript_scope: TranscriptScope,
    pub stream_state: StreamState,
    pub stream_ticks: usize,
    pub walk_order: Vec<String>,
    pub subagent_walk_order: Vec<String>,
    pub nav_history: Vec<NavOrigin>,
    pub external_origin: Option<ReturnPoint>,
}

impl FlowViewState {
    pub(crate) fn new(docks: Docks, walk_order: Vec<String>) -> Self {
        let selected_id = walk_order.first().cloned();
        Self {
            docks,
            selected_source: FleetSource::Demo,
            scope: GraphScope::AllSessions,
            age_filter: AgeFilter::TwentyFourHours,
            show_subagents: true,
            active_tab: ActiveTab::Graph,
            selected_id,
            subagents_parent_id: None,
            transcript_session_id: None,
            transcript_detail: TranscriptDetail::Summary,
            transcript_scope: TranscriptScope::FullSession,
            stream_state: StreamState::Live,
            stream_ticks: 0,
            walk_order,
            subagent_walk_order: Vec::new(),
            nav_history: Vec::new(),
            external_origin: None,
        }
    }

    pub(crate) fn reset_for_source(&mut self, source: FleetSource) {
        self.selected_source = source;
        self.scope = GraphScope::AllSessions;
        self.active_tab = ActiveTab::Graph;
        self.subagents_parent_id = None;
        self.transcript_session_id = None;
        self.transcript_scope = TranscriptScope::FullSession;
        self.nav_history.clear();
    }

    pub(crate) fn set_scope(&mut self, scope: GraphScope) {
        self.transcript_scope = match &scope {
            GraphScope::AllSessions => TranscriptScope::FullSession,
            GraphScope::Thread(_) => TranscriptScope::ThreadOnly,
        };
        self.scope = scope;
        self.active_tab = ActiveTab::Graph;
    }

    pub(crate) fn push_origin(&mut self, label: String) {
        let view = match self.active_tab {
            ActiveTab::Graph => OriginView::Graph {
                selected_id: self.selected_id.clone(),
            },
            ActiveTab::Subagents => match &self.subagents_parent_id {
                Some(parent_id) => OriginView::Subagents {
                    parent_id: parent_id.clone(),
                    selected_id: self.selected_id.clone(),
                },
                None => OriginView::Graph {
                    selected_id: self.selected_id.clone(),
                },
            },
            ActiveTab::Transcript => match &self.transcript_session_id {
                Some(session_id) => OriginView::Transcript {
                    session_id: session_id.clone(),
                    subagents_parent_id: self.subagents_parent_id.clone(),
                },
                None => OriginView::Graph {
                    selected_id: self.selected_id.clone(),
                },
            },
        };
        let origin = NavOrigin {
            view,
            scope: self.scope.clone(),
            transcript_detail: self.transcript_detail,
            label,
        };
        if self.nav_history.last() == Some(&origin) {
            return;
        }
        if self.nav_history.len() >= MAX_NAV_HISTORY {
            self.nav_history.remove(0);
        }
        self.nav_history.push(origin);
    }

    pub(crate) fn pop_origin(&mut self) -> Option<NavOrigin> {
        let origin = self.nav_history.pop()?;
        self.transcript_scope = match &origin.scope {
            GraphScope::AllSessions => TranscriptScope::FullSession,
            GraphScope::Thread(_) => TranscriptScope::ThreadOnly,
        };
        self.scope = origin.scope.clone();
        self.transcript_detail = origin.transcript_detail;
        match &origin.view {
            OriginView::Graph { selected_id } => {
                self.active_tab = ActiveTab::Graph;
                self.selected_id = selected_id.clone();
                self.subagents_parent_id = None;
                self.transcript_session_id = None;
            }
            OriginView::Subagents {
                parent_id,
                selected_id,
            } => {
                self.active_tab = ActiveTab::Subagents;
                self.selected_id = selected_id.clone();
                self.subagents_parent_id = Some(parent_id.clone());
                self.transcript_session_id = None;
            }
            OriginView::Transcript {
                session_id,
                subagents_parent_id,
            } => {
                self.active_tab = ActiveTab::Transcript;
                self.selected_id = Some(session_id.clone());
                self.subagents_parent_id = subagents_parent_id.clone();
                self.transcript_session_id = Some(session_id.clone());
            }
        }
        Some(origin)
    }

    pub(crate) fn back_destination_label(&self) -> Option<&str> {
        self.nav_history
            .last()
            .map(|origin| origin.label.as_str())
            .or_else(|| {
                self.external_origin
                    .as_ref()
                    .map(|origin| origin.label.as_ref())
            })
    }

    pub(crate) fn close_subagents(&mut self) {
        self.subagents_parent_id = None;
        if self.active_tab == ActiveTab::Subagents {
            self.active_tab = ActiveTab::Graph;
        }
    }

    pub(crate) fn close_transcript(&mut self) {
        self.transcript_session_id = None;
        if self.active_tab == ActiveTab::Transcript {
            self.active_tab = if self.subagents_parent_id.is_some() {
                ActiveTab::Subagents
            } else {
                ActiveTab::Graph
            };
        }
    }

    pub(crate) fn select_tab_index(&mut self, index: usize) {
        let mut cursor = 0usize;
        if index == cursor {
            self.active_tab = ActiveTab::Graph;
            return;
        }
        if self.subagents_parent_id.is_some() {
            cursor += 1;
            if index == cursor {
                self.active_tab = ActiveTab::Subagents;
                return;
            }
        }
        if self.transcript_session_id.is_some() {
            cursor += 1;
            if index == cursor {
                self.active_tab = ActiveTab::Transcript;
            }
        }
    }

    pub(crate) fn active_walk_order(&self) -> &[String] {
        match self.active_tab {
            ActiveTab::Subagents => &self.subagent_walk_order,
            ActiveTab::Graph | ActiveTab::Transcript => &self.walk_order,
        }
    }
}

/// Parsed internal `session-flow://` navigation route.
pub(crate) enum FlowRoute<'a> {
    Thread(&'a str),
    ThreadRef {
        scheme: &'a str,
        channel: &'a str,
        root_id: &'a str,
    },
    Subagents(&'a str),
    Transcript(&'a str),
    Summary(&'a str),
    Detail(TranscriptDetail),
    SidebarSummary(bool),
    Focus(&'a str),
}

pub(crate) fn parse_route(url: &str) -> Option<FlowRoute<'_>> {
    let route = url.strip_prefix("session-flow://")?;
    let (kind, rest) = route.split_once('/')?;
    match kind {
        "thread" => Some(parse_thread_route(rest)),
        "conversation" => Some(FlowRoute::Thread(rest)),
        "subagents" => Some(FlowRoute::Subagents(rest)),
        "transcript" => Some(FlowRoute::Transcript(rest)),
        "summary" => Some(FlowRoute::Summary(rest)),
        "detail" => TranscriptDetail::from_slug(rest).map(FlowRoute::Detail),
        "sidebar-summary" => match rest {
            "on" | "true" => Some(FlowRoute::SidebarSummary(true)),
            "off" | "false" => Some(FlowRoute::SidebarSummary(false)),
            _ => None,
        },
        "focus" => Some(FlowRoute::Focus(rest)),
        _ => None,
    }
}

fn parse_thread_route(rest: &str) -> FlowRoute<'_> {
    const THREAD_REF_PARTS: usize = 3;
    let mut parts = rest.splitn(THREAD_REF_PARTS, '/');
    if let (Some(scheme), Some(channel), Some(root_id)) = (parts.next(), parts.next(), parts.next())
        && !scheme.is_empty()
        && !channel.is_empty()
        && !root_id.is_empty()
    {
        return FlowRoute::ThreadRef {
            scheme,
            channel,
            root_id,
        };
    }
    FlowRoute::Thread(rest)
}
