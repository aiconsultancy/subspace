use std::rc::Rc;

use gpui_kit::App;
use subspace_client_irc::{BufferKey, Member};

use crate::fleet::Roster;
use crate::hub::Hub;
use crate::state::Statuses;

use super::{Rank, groups};

#[derive(Default)]
pub(super) struct Cached {
    pub(super) members: Vec<Member>,
    pub(super) sections: Vec<(Rank, Vec<Member>)>,
    pub(super) own: Option<String>,
    pub(super) statuses: Statuses,
    pub(super) roster: Rc<Roster>,
}

impl Cached {
    pub(super) fn refresh(&mut self, hub: &Hub, buffer: &BufferKey, cx: &App) -> bool {
        let next_members = hub.state.buffer(buffer).map_or(&[][..], |h| &h.members);
        let network = hub.state.network(&buffer.network);
        let next_own = network.map(|n| n.nick.as_str());
        let next_statuses = network.map(|n| &n.statuses);
        let next_roster = hub.roster(&buffer.network, cx);
        let mut changed = false;
        if self.members.as_slice() != next_members {
            self.members = next_members.to_vec();
            self.sections = owned_groups(&self.members);
            changed = true;
        }
        if self.own.as_deref() != next_own {
            self.own = next_own.map(str::to_owned);
            changed = true;
        }
        let statuses_changed = next_statuses.map_or(self.statuses != Statuses::default(), |s| {
            &self.statuses != s
        });
        if statuses_changed {
            self.statuses = next_statuses.cloned().unwrap_or_default();
            changed = true;
        }
        if *self.roster != *next_roster {
            self.roster = next_roster;
            changed = true;
        }
        changed
    }
}

fn owned_groups(members: &[Member]) -> Vec<(Rank, Vec<Member>)> {
    groups(members)
        .into_iter()
        .map(|(rank, list)| (rank, list.into_iter().cloned().collect()))
        .collect()
}
