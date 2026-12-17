//! Held state for live Stargate fleet connections, fetched Session Flow data,
//! in-memory session details cache, and active stream watches.

use std::collections::HashMap;

use gpui_kit::{Entity, Subscription, Task};
use subspace_client_fleet::navigation::OpenSessionFlowThread;
use subspace_client_fleet::{FleetApi, FleetFollow, FleetState};

use crate::live_details::CachedSessionDetails;
use crate::live_watch::LiveActivityWatch;
use crate::model::AgeFilter;
use crate::records::FleetData;

/// Summary of one configured live fleet from `FleetApi`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LiveFleetEntry {
    pub id: String,
    pub name: String,
    pub state: FleetState,
}

/// Live fleet connections, fetched Session Flow dataset, and active stream watches.
pub(crate) struct LiveFleetState {
    pub data: Option<FleetData>,
    pub fleets: Vec<LiveFleetEntry>,
    pub banner: Option<(String, String)>,
    pub loading_transcript: Option<String>,
    pub pending_thread: Option<OpenSessionFlowThread>,
    pub api: Option<Entity<FleetApi>>,
    pub follow: Option<FleetFollow>,
    pub _obs: Option<Subscription>,
    pub flow_generation: u64,
    pub flow_task: Option<Task<()>>,
    pub loaded_flow_key: Option<(String, AgeFilter, u64)>,
    pub unsupported_fleet: Option<String>,
    pub transcript_generation: u64,
    pub transcript_task: Option<Task<()>>,
    pub transcript_cache: HashMap<String, CachedSessionDetails>,
    pub activity_watch: Option<LiveActivityWatch>,
}

impl LiveFleetState {
    pub(crate) fn new(api: Option<Entity<FleetApi>>, obs: Option<Subscription>) -> Self {
        Self {
            data: None,
            fleets: Vec::new(),
            banner: None,
            loading_transcript: None,
            pending_thread: None,
            api,
            follow: None,
            _obs: obs,
            flow_generation: 0,
            flow_task: None,
            loaded_flow_key: None,
            unsupported_fleet: None,
            transcript_generation: 0,
            transcript_task: None,
            transcript_cache: HashMap::new(),
            activity_watch: None,
        }
    }

    pub(crate) fn clear_live_session_state(&mut self) {
        self.flow_generation = self.flow_generation.wrapping_add(1);
        self.flow_task = None;
        self.loaded_flow_key = None;
        self.unsupported_fleet = None;
        self.transcript_generation = self.transcript_generation.wrapping_add(1);
        self.transcript_task = None;
        self.loading_transcript = None;
        self.transcript_cache.clear();
        self.activity_watch = None;
        self.banner = None;
    }
}
