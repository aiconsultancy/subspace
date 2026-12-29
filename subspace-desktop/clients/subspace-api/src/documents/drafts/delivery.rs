//! Where a private draft is, as its file records it.

use serde::{Deserialize, Serialize};

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
pub(super) enum Delivery {
    Device,
    Pending {
        // The server draft that holds an earlier version of this text.
        token: Option<String>,
        // Another draft that the person chose to replace.
        replaces: Option<String>,
        // Fingerprint of a PUT whose response might have been lost.
        attempted: Option<String>,
    },
    Server {
        token: String,
    },
}

impl Delivery {
    /// The same draft with text that is yet to be delivered.
    pub(super) fn pending(self) -> Self {
        let token = match self {
            Self::Device => None,
            Self::Server { token } => Some(token),
            pending => return pending,
        };
        Self::Pending {
            token,
            replaces: None,
            attempted: None,
        }
    }
}
