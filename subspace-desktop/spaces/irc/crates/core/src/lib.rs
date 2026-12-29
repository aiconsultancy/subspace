//! The Channels Space's state without a UI: every network and buffer built
//! from the IRC runtime's events, the transcript's grouping of lines, the
//! live status of agent requests, message markup and reactions, the
//! account's networks and the network settings' rules. No GPUI, so any app can share it.

#![warn(unreachable_pub, unnameable_types)]

pub mod editor;
pub mod endpoint;
pub mod lines;
pub mod managed;
pub mod markup;
pub mod nick;
pub mod reactions;
pub mod state;
pub mod styled;
pub mod thread_status;

#[cfg(test)]
mod conversations;
#[cfg(any(test, feature = "test-support"))]
pub mod test_support;
