//! A fleet agent's rank and how Channels marks it.

use subspace_api_client::model::AgentRank;
use subspace_framework::dashboard::Tone;
use subspace_framework::dashboard::avatar::{AgentRank as AvatarRank, FleetUniverse};

/// A fleet agent's rank, as the API has it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Rank {
    RearAdmiral,
    Captain,
    Crew,
}

impl Rank {
    /// The rank of an API agent; `None` for a rank this build does not know.
    pub(super) fn of(rank: AgentRank) -> Option<Self> {
        match rank {
            AgentRank::RearAdmiral => Some(Self::RearAdmiral),
            AgentRank::Captain => Some(Self::Captain),
            AgentRank::Crew => Some(Self::Crew),
            _ => None,
        }
    }

    /// The quiet note beside a member, such as in the member list.
    pub(crate) fn note(self, universe: FleetUniverse) -> &'static str {
        self.agent_rank().title_in(universe)
    }

    /// The tone of the agent's name and mark: crew keep a person's tone.
    pub(crate) fn tone(self) -> Option<Tone> {
        self.avatar(FleetUniverse::Space).map(AvatarRank::tone)
    }

    /// Space uses personal avatars for crew. The other universes give them a role glyph.
    pub(crate) fn avatar(self, universe: FleetUniverse) -> Option<AvatarRank> {
        (self != Self::Crew || universe != FleetUniverse::Space).then(|| self.agent_rank())
    }

    fn agent_rank(self) -> AvatarRank {
        match self {
            Self::RearAdmiral => AvatarRank::RearAdmiral,
            Self::Captain => AvatarRank::Captain,
            Self::Crew => AvatarRank::Crew,
        }
    }
}
