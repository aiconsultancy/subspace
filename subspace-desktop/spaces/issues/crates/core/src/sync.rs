//! What the hub's snapshot means for the board and its Settings page. The
//! board reads a snapshot only when the hub's version changes, and never
//! drains the hub's events; everything here is pure.

use std::time::Instant;

use subspace_api_client::hub::{HubSnapshot, HubStatus, LiveStatus, ReadError};
use subspace_api_client::model::{IssueGroups, Project};

use crate::listing::{Failure, IssueGroup, ListId, More, Status};
use crate::model::StateKind;
use crate::scope::Access;

/// The board's state from one snapshot.
///
/// Its parts are read through accessors, and only [`view`] builds one. The
/// list's groups and the paging identity that read them travel together in
/// [`ListSnapshot`], so they cannot be paired across snapshots.
#[derive(Debug, Clone)]
pub struct HubView {
    profile_name: String,
    access: Access,
    projects: Vec<Project>,
    list: ListSnapshot,
    live: LiveStatus,
}

impl HubView {
    // qual:allow(dry, boilerplate) reason: "Only `view` builds one, so its parts stay coupled."
    pub fn profile_name(&self) -> &str {
        &self.profile_name
    }

    // qual:allow(dry, boilerplate) reason: "Only `view` builds one, so its parts stay coupled."
    pub fn access(&self) -> &Access {
        &self.access
    }

    // qual:allow(dry, boilerplate) reason: "Only `view` builds one, so its parts stay coupled."
    pub fn projects(&self) -> &[Project] {
        &self.projects
    }

    // qual:allow(dry, boilerplate) reason: "Only `view` builds one, so its parts stay coupled."
    pub fn list(&self) -> &ListSnapshot {
        &self.list
    }

    /// The list parts, for the list that keeps them.
    // qual:allow(dry, boilerplate) reason: "Hands the list parts to the one owner that keeps them; the view itself is not a field holder."
    pub fn into_list(self) -> ListSnapshot {
        self.list
    }

    // qual:allow(dry, boilerplate) reason: "Only `view` builds one, so its parts stay coupled."
    pub fn live(&self) -> LiveStatus {
        self.live
    }

    /// A view carrying only this list, for the Space's tests.
    // Only the Space's tests call this; the core's own tests use the hub.
    #[cfg(any(test, feature = "test-support"))]
    #[allow(dead_code)]
    pub fn fixture(
        access: Access,
        projects: Vec<Project>,
        groups: Option<Vec<IssueGroup>>,
    ) -> Self {
        HubView {
            profile_name: "Fixture".into(),
            access,
            projects,
            list: ListSnapshot {
                groups,
                list_project: None,
                read_at: None,
                list: None,
                request_revision: 0,
                status: Status::Idle,
                hidden_subissues_count: None,
                my_issues_count: None,
            },
            live: LiveStatus::Off,
        }
    }
}

/// The list parts of one snapshot: the groups read, the list and request
/// revision they belong to, and how that read ended. Built only by [`view`].
// qual:allow(srp, god_struct) reason: "The parts are one snapshot's facts, read separately; the coupling that matters is that only `view` builds them."
#[derive(Debug, Clone)]
pub struct ListSnapshot {
    groups: Option<Vec<IssueGroup>>,
    list_project: Option<String>,
    read_at: Option<Instant>,
    list: Option<ListId>,
    request_revision: u64,
    status: Status,
    hidden_subissues_count: Option<u32>,
    my_issues_count: Option<u32>,
}

impl ListSnapshot {
    pub fn list_project(&self) -> Option<&str> {
        self.list_project.as_deref()
    }

    // qual:allow(dry, boilerplate) reason: "Only `view` builds one, so its parts stay coupled."
    pub fn read_at(&self) -> Option<Instant> {
        self.read_at
    }

    // qual:allow(dry, boilerplate) reason: "Only `view` builds one, so its parts stay coupled."
    pub fn list_id(&self) -> Option<ListId> {
        self.list
    }

    // qual:allow(dry, boilerplate) reason: "Only `view` builds one, so its parts stay coupled."
    pub fn request_revision(&self) -> u64 {
        self.request_revision
    }

    // qual:allow(dry, boilerplate) reason: "Only `view` builds one, so its parts stay coupled."
    pub fn status(&self) -> &Status {
        &self.status
    }

    // qual:allow(dry, boilerplate) reason: "Only `view` builds one, so its parts stay coupled."
    pub fn hidden_subissues_count(&self) -> Option<u32> {
        self.hidden_subissues_count
    }

    // qual:allow(dry, boilerplate) reason: "Only `view` builds one, so its parts stay coupled."
    pub fn my_issues_count(&self) -> Option<u32> {
        self.my_issues_count
    }

    pub fn has_groups(&self) -> bool {
        self.groups.is_some()
    }

    /// The groups this snapshot read, for the board to shape and keep.
    // qual:allow(dry, boilerplate) reason: "Only `view` builds one, so its parts stay coupled."
    pub fn into_groups(self) -> Option<Vec<IssueGroup>> {
        self.groups
    }
}

pub fn view(snapshot: &HubSnapshot) -> HubView {
    let pages = |index| (snapshot.page_loading(index), snapshot.page_failed(index));
    HubView {
        profile_name: snapshot.profile_name().to_owned(),
        access: access(snapshot.status(), snapshot.me()),
        projects: snapshot.projects().to_vec(),
        list: ListSnapshot {
            groups: snapshot
                .list()
                .map(|list| groups(list, snapshot.projects(), pages)),
            list_project: snapshot.list_project().map(str::to_owned),
            read_at: snapshot.updated_at(),
            list: snapshot.list_id().map(|installation| ListId {
                generation: snapshot.generation(),
                installation,
            }),
            request_revision: snapshot.list_revision(),
            status: list_status(snapshot.status(), snapshot.list_loading()),
            hidden_subissues_count: snapshot.hidden_subissues_count(),
            my_issues_count: snapshot.my_issues_count(),
        },
        live: snapshot.live(),
    }
}

/// The board's words for a refused or failed read. Nothing from a response
/// body reaches them.
pub fn failure(error: &ReadError) -> Failure {
    match error {
        ReadError::SignInNeeded => Failure::Edge,
        ReadError::Forbidden => Failure::Forbidden,
        ReadError::Network => Failure::Network,
        ReadError::Response { status } => Failure::Unexpected { status: *status },
        ReadError::OrganisationNeeded => Failure::Organisation,
    }
}

pub fn access(status: &HubStatus, me: Option<&subspace_api_client::model::Me>) -> Access {
    match status {
        HubStatus::Error(error) if me.is_some() && !failure(error).is_account_level() => {
            Access::Ready {
                display_name: me.map(|me| me.display_name.clone()).unwrap_or_default(),
            }
        }
        HubStatus::Error(error) => Access::Failed(failure(error)),
        HubStatus::Stopped => Access::Failed(Failure::Offline),
        _ => me.map_or(Access::Starting, |me| Access::Ready {
            display_name: me.display_name.clone(),
        }),
    }
}

/// The list's read status: reading, a read error that keeps the list in
/// view, or settled.
pub(crate) fn list_status(status: &HubStatus, loading: bool) -> Status {
    if loading {
        return Status::Loading;
    }
    match status {
        HubStatus::Error(error) => Status::Failed(failure(error)),
        _ => Status::Idle,
    }
}

/// The hub's groups as the board draws them. A project's group takes its
/// workflow state's name; a state type's takes Subspace API's default name.
pub(crate) fn groups(
    list: &IssueGroups,
    projects: &[Project],
    pages: impl Fn(usize) -> (bool, bool),
) -> Vec<IssueGroup> {
    list.groups
        .iter()
        .enumerate()
        .map(|(index, group)| IssueGroup {
            index,
            key: group
                .state_id
                .clone()
                .unwrap_or_else(|| group.state_type.clone()),
            name: group_name(group, projects),
            kind: StateKind::parse(&group.state_type),
            total: Some(group.count),
            rows: group.items.clone(),
            more: more(group, pages(index)),
        })
        .collect()
}

fn group_name(group: &subspace_api_client::model::IssueGroup, projects: &[Project]) -> String {
    let workflow = group.state_id.as_deref().and_then(|id| {
        projects
            .iter()
            .flat_map(|project| &project.states)
            .find(|state| state.id == id)
            .map(|state| state.name.clone())
    });
    let shown = group
        .items
        .first()
        .map(|item| item.fields.state.name.clone());
    workflow
        .or(shown)
        .unwrap_or_else(|| StateKind::parse(&group.state_type).label().to_owned())
}

/// What lies past a group's loaded rows, as the hub's `load_more` reads it.
pub(crate) fn more(
    group: &subspace_api_client::model::IssueGroup,
    (loading, failed): (bool, bool),
) -> More {
    let loaded = group.items.len();
    let all_loaded = loaded >= group.count as usize;
    match (
        loading,
        failed,
        all_loaded,
        loaded == 0,
        group.next_cursor.is_some(),
    ) {
        (true, ..) => More::Loading,
        (_, true, ..) => More::Failed,
        (_, _, true, ..) => More::None,
        (_, _, _, true, _) => More::Unread,
        (_, _, _, _, true) => More::Available,
        _ => More::None,
    }
}

#[cfg(test)]
#[path = "tests/sync.rs"]
mod tests;
