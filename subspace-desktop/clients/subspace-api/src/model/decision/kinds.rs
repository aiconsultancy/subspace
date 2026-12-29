use serde::Deserialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum DecisionStatus {
    Proposed,
    Accepted,
    Rejected,
    Superseded,
    Withdrawn,
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum DecisionMakerType {
    Human,
    Agent,
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum AgentRank {
    RearAdmiral,
    Captain,
    Crew,
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum DecisionEvidenceKind {
    IrcMessage,
    TeamsMessage,
    SubspaceComment,
    DocumentOrUrl,
    Meeting,
    #[serde(other)]
    Other,
}

impl DecisionStatus {
    // qual:allow(dry, repeated_matches) reason: "Each enum owns its labels. The six-arm matches rustqual groups here are for unrelated types."
    pub fn label(self) -> &'static str {
        match self {
            Self::Proposed => "Proposed",
            Self::Accepted => "Accepted",
            Self::Rejected => "Rejected",
            Self::Superseded => "Superseded",
            Self::Withdrawn => "Withdrawn",
            Self::Other => "Unknown status",
        }
    }
}
