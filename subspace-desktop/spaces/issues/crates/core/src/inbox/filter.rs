//! The Inbox's filters: unread or all, who sent it, important only, and the
//! type chips, each of which covers one or more of the API's types.

use std::collections::BTreeSet;

use subspace_api_client::model::{NotificationFilter, NotificationFrom, NotificationType};

/// A type chip in the toolbar.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Chip {
    MentionsAndAssignments,
    StateChanges,
    Comments,
    Decisions,
    /// Only where the service has comments on documents.
    Documents,
}

impl Chip {
    pub const ALL: [Self; 5] = [
        Self::MentionsAndAssignments,
        Self::StateChanges,
        Self::Comments,
        Self::Decisions,
        Self::Documents,
    ];

    // qual:allow(dry, repeated_matches) reason: "This enum has one mapping of its own; rustqual groups unrelated enums only because their variant matches share one shape."
    pub fn label(self) -> &'static str {
        match self {
            Self::MentionsAndAssignments => "Mentions & assignments",
            Self::StateChanges => "State changes",
            Self::Comments => "Comments",
            Self::Decisions => "Decisions",
            Self::Documents => "Documents",
        }
    }

    /// The API's types the chip covers.
    pub fn types(self) -> &'static [NotificationType] {
        match self {
            Self::MentionsAndAssignments => {
                &[NotificationType::Mentioned, NotificationType::IssueAssigned]
            }
            Self::StateChanges => &[NotificationType::IssueStateChanged],
            Self::Comments => &[NotificationType::IssueCommentAdded],
            Self::Decisions => &[
                NotificationType::DecisionAnswerChanged,
                NotificationType::DecisionCommentAdded,
            ],
            Self::Documents => &[
                NotificationType::DocumentCommentAdded,
                NotificationType::DocumentRevisionAdded,
            ],
        }
    }
}

/// The chip a type belongs to; none for a type the desktop does not know,
/// which still shows while no chip is chosen.
pub fn chip_of(kind: Option<NotificationType>) -> Option<Chip> {
    let kind = kind?;
    Chip::ALL
        .into_iter()
        .find(|chip| chip.types().contains(&kind))
}

const CAUGHT_UP: &str = "You\u{2019}re all caught up";

/// What an empty list says, and whether it offers Clear filters.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Empty {
    pub title: &'static str,
    pub hint: &'static str,
    pub clear: bool,
}

/// Unread or all.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Shown {
    #[default]
    Unread,
    All,
}

/// What the Inbox shows. The default is every unread notification.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct InboxFilter {
    pub shown: Shown,
    pub from: Option<NotificationFrom>,
    pub important: bool,
    pub chips: BTreeSet<Chip>,
}

impl InboxFilter {
    /// Adds the chip, or takes it away.
    pub fn toggle(&mut self, chip: Chip) {
        if !self.chips.remove(&chip) {
            self.chips.insert(chip);
        }
    }

    /// The filter as the API takes it: no chip means every type.
    pub fn request(&self) -> NotificationFilter {
        NotificationFilter {
            types: self
                .chips
                .iter()
                .flat_map(|chip| chip.types().iter().copied())
                .collect(),
            from: self.from,
            important: self.important,
        }
    }

    /// Whether a notification of `kind` from `from` is one the filter
    /// matches, read or not.
    pub fn matches(&self, kind: Option<NotificationType>, from: NotificationFrom) -> bool {
        let chip =
            self.chips.is_empty() || chip_of(kind).is_some_and(|chip| self.chips.contains(&chip));
        let sender = self.from.is_none_or(|wanted| wanted == from);
        let important = !self.important || subspace_api_client::model::important(kind, from);
        chip && sender && important
    }

    /// What the list says when it lists nothing.
    pub fn empty(&self) -> Empty {
        let narrowed = self.from.is_some() || self.important || !self.chips.is_empty();
        let (title, hint, clear) = match (self.shown, narrowed) {
            (Shown::Unread, true) => (
                CAUGHT_UP,
                "Nothing unread matches these filters. Choose All to see earlier notifications.",
                false,
            ),
            (Shown::Unread, false) => {
                (CAUGHT_UP, "Choose All to see earlier notifications.", false)
            }
            (Shown::All, true) => (
                "No matching notifications",
                "Clear the filters to see the rest of your inbox.",
                true,
            ),
            (Shown::All, false) => (
                "No notifications yet",
                "Mentions, assignments and activity on issues you follow appear here.",
                false,
            ),
        };
        Empty { title, hint, clear }
    }
}
