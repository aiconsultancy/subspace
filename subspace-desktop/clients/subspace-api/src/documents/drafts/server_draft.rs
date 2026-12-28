//! A server draft's token and text identify an edit across delivery attempts.

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::{Delivery, DocumentDraft};

/// The server draft shown to the person when it differs from their local copy.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct ServerDocumentDraft {
    pub(super) token: String,
    pub base_revision: u32,
    pub title: String,
    pub content: String,
}

impl std::fmt::Debug for ServerDocumentDraft {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("ServerDocumentDraft([redacted])")
    }
}

impl ServerDocumentDraft {
    pub(super) fn belongs_to(&self, local: &DocumentDraft) -> bool {
        let (token, attempted) = match &local.delivery {
            Delivery::Device => return false,
            Delivery::Server { token } => (Some(token), None),
            Delivery::Pending {
                token, attempted, ..
            } => (token.as_ref(), attempted.as_ref()),
        };
        token == Some(&self.token)
            || same_text(self, local)
            || attempted.is_some_and(|sent| {
                *sent == fingerprint(self.base_revision, &self.title, &self.content)
            })
    }

    /// Whether the person saw this version and chose their own text over it.
    pub(super) fn may_be_replaced_by(&self, local: &DocumentDraft) -> bool {
        matches!(&local.delivery, Delivery::Pending { replaces: Some(token), .. } if *token == self.token)
    }
}

pub(super) fn fingerprint(revision: u32, title: &str, content: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(revision.to_be_bytes());
    hash.update((title.len() as u64).to_be_bytes());
    hash.update(title.as_bytes());
    hash.update(content.as_bytes());
    URL_SAFE_NO_PAD.encode(hash.finalize())
}

pub(super) fn same_text(remote: &ServerDocumentDraft, local: &DocumentDraft) -> bool {
    remote.base_revision == local.base_revision
        && remote.title == local.title
        && remote.content == local.content
}
