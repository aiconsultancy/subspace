//! The Issues Space's logic, without a UI: what the list has read, the
//! filters it applies, the Inbox's filters, days and selection, the scope's
//! words for connection and failed-read states, the hub's snapshot as the
//! views draw it, and the Markdown and property choices the issue pages
//! prepare.
//!
//! The views, their GPUI types and the board stay in `spaces/issues`. Nothing
//! here reads or writes the network; the Space owns the hub and its reads.
//!
//! The public surface is what the Space uses: no item is exported in
//! anticipation of another caller, and no signature names a type the crate
//! itself cannot be used to write down.

#![warn(unreachable_pub)]
#![warn(unnameable_types)]

pub mod filters;
pub mod inbox;
mod list_parts;
pub mod listing;
/// Subspace API Markdown preparation, which the API client owns so the
/// Decisions Space shares it.
pub use subspace_api_client::markdown;
pub mod model;
pub mod properties;
pub mod scope;
mod snapshot;
pub mod sync;

#[cfg(any(test, feature = "test-support"))]
pub mod test_support;
