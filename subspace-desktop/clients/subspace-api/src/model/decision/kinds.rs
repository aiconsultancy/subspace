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
