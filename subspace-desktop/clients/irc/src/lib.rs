//! IRC with IRCv3 for Subspace: protocol parsing, connections and per-network
//! session state, run on a background runtime and driven by [`Command`]s.

#[cfg(test)]
mod cleanroom_acceptance;

mod codec;
mod connection;
pub mod format;
pub mod model;
mod network;
mod proto;
pub mod reactions;
pub mod runtime;
mod session;
#[cfg(any(test, feature = "test-support"))]
pub mod test_support;

pub use connection::proxy::{configure_embedded_proxy, configure_embedded_proxy_with_ca};
pub use model::{
    Anchor, BufferKey, Casemapping, Command, ConnectionStatus, CredentialSource, Event,
    IssuedLogin, IssuedPassword, Line, LineKind, ListedChannel, Member, NetworkConfig, NetworkId,
    Reaction, ReactionChange, ReactionError, Sasl, SendResult, Target, ThreadRoots, TlsVerifier,
    Typing, Update,
};
pub use runtime::Runtime;
pub use session::{
    COMMANDS, CommandHelp, DECISION_QUESTION_TAG, FirstArgument, KEPT_CLIENT_TAGS,
    MAX_INLINE_BYTES, PROGRESS_TAG, check_draft, check_inline_text, connection_batches,
    draft_line_limit, message_budget, private_recipients, private_tag_recipients, raw_reactions,
    status_text,
};
