//! What Channels adds to the core's reactions: whether a reaction may be
//! sent now ([`gate`]), and which messages offer an agent's Stop ([`stop`]).

pub(crate) mod gate;
pub(crate) mod stop;
#[cfg(test)]
mod tests;
