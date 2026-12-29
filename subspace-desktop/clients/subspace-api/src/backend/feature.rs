//! The features a backend may or may not serve, by the names NETT's
//! capability list gives them.

/// Features a backend may or may not serve. Subspace API serves them all.
/// NETT is adding most of them, and says which it serves for the selected
/// organisation; until it does, a NETT build leaves them out.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum Feature {
    /// Initiatives with IRC channels, stakeholders and a fleet.
    InitiativeChannels,
    /// Temporary chat uploads for pastes and files in Channels.
    ChatUploads,
    /// Standalone issue attachments, and uploading comment images.
    Attachments,
    /// Moving an issue to another project with a preview.
    IssueMoves,
    /// NETT records each move confirmation under its plan token, so an
    /// identical confirmation after a lost reply replays the recorded
    /// result instead of being refused.
    IssueMoveReplay,
    /// Repository mapping, the reverse lookup and deployment statuses. The
    /// desktop does not use NETT's yet.
    Repositories,
    /// The issue update stream.
    Updates,
    /// The person's notification inbox with Subspace API's routes, unread
    /// counts and filters. NETT does not name it yet.
    NotificationInbox,
    /// Pages have parents, sibling order and an archive choice for children.
    DocumentNesting,
    DocumentComments,
    DocumentReviews,
    DocumentTemplates,
    DocumentFavourites,
}

impl Feature {
    pub(super) const ALL: [Self; 13] = [
        Self::InitiativeChannels,
        Self::ChatUploads,
        Self::Attachments,
        Self::IssueMoves,
        Self::IssueMoveReplay,
        Self::Repositories,
        Self::Updates,
        Self::NotificationInbox,
        Self::DocumentNesting,
        Self::DocumentComments,
        Self::DocumentReviews,
        Self::DocumentTemplates,
        Self::DocumentFavourites,
    ];

    /// The name NETT uses for the feature in its capability list.
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::InitiativeChannels => "initiativeChannels",
            Self::ChatUploads => "chatUploads",
            Self::Attachments => "attachments",
            Self::IssueMoves => "issueMoves",
            Self::IssueMoveReplay => "issueMoveReplay",
            Self::Repositories => "repositories",
            Self::Updates => "updates",
            Self::NotificationInbox => "notificationInbox",
            Self::DocumentNesting => "documentNesting",
            Self::DocumentComments => "documentComments",
            Self::DocumentReviews => "documentReviews",
            Self::DocumentTemplates => "documentTemplates",
            Self::DocumentFavourites => "documentFavourites",
        }
    }

    pub(super) fn bit(self) -> u16 {
        1 << Self::ALL
            .iter()
            .position(|feature| *feature == self)
            .unwrap_or(0)
    }
}
