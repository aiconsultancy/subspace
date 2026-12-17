//! Stargate's Fleet API for the desktop: blocking reads of a fleet and its
//! ships ([`FleetClient`]), the fleet's event stream followed in the
//! background with reconnect, backoff and a polling fallback ([`Feed`]),
//! one saved token per fleet bound to the address it was saved for
//! ([`TokenStore`]), and the app-wide service that ties them to the fleets
//! the Subspace API assigns to the person's initiatives ([`FleetApi`]),
//! and an officer's turns ([`activity`]): the snapshot, its paged items and
//! the `agent-activity` events the fleet's one stream carries while
//! something watches the officer ([`FleetApi::watch_activity`]).
//!
//! Blocking calls never run in render: use `cx.background_spawn`, or the
//! service, which does. A token is only ever sent in the `Authorization`
//! header, to the address it was saved for; it never appears in a URL, a
//! log line or an error.

pub mod activity;
mod address;
mod client;
mod crew;
pub mod diff;
mod directory;
mod error;
mod events;
mod feed;
pub mod model;
pub mod navigation;
mod operator_network;
mod service;
pub mod session_flow;
pub mod settings;
mod stream;
mod tokens;

pub use address::FleetAddress;
pub use client::{FleetClient, crew_detail_json_limit};
pub use crew::CrewDetail;
pub use directory::{FleetRecord, FleetState, SharedFleet, fleets_of};
pub use error::Error;
pub use events::FleetEvent;
pub use feed::{Feed, FleetSnapshot, Link, MAX_ACTIVITY};
pub use operator_network::{
    OperatorProxy, configure_operator_proxy, configured_operator_proxy,
    headscale_service_auth_configured, operator_proxy, uses_headscale_service_auth,
};
pub use service::{ActivityWatch, FleetAccess, FleetApi, FleetFollow, FleetInfo, TokenError};
pub use tokens::{SavedToken, StoreError, TOKEN_FILE, TokenMismatch, TokenStore};

#[cfg(test)]
mod tests;
