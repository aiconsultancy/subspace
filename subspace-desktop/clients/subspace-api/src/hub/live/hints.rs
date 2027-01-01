//! What a hint touches in the shown state, and the reads it leads to.
use super::{Shared, Task, enqueue};
use crate::{hub::IssueStatus, hub::State, live::IssueChanged, model::IssueDetail};
use std::{collections::BTreeSet, time::Instant};

/// The projects of what shows: the selected one or those of the rows, and the
/// open issue's.
fn shown(state: &State) -> BTreeSet<String> {
    let open = state
        .snapshot
        .issue
        .as_ref()
        .and_then(|issue| issue.detail.as_ref())
        .map(|detail| detail.fields.project_key.clone());
    let listed: BTreeSet<String> = match &state.snapshot.selected_project {
        Some(project) => BTreeSet::from([project.clone()]),
        None => state
            .snapshot
            .list
            .iter()
            .flat_map(|list| &list.groups)
            .flat_map(|group| &group.items)
            .map(|row| row.fields.project_key.clone())
            .collect(),
    };
    listed.into_iter().chain(open).collect()
}

/// Whether the stream of `projects` tells of everything that shows. It tells
/// nothing of an archived project, and leaves out those that exceed its limit.
pub(super) fn covers(state: &State, projects: &BTreeSet<String>) -> bool {
    shown(state).is_subset(projects) && wanted(state).is_subset(projects)
}

/// The projects to follow. All projects also follows the catalogue so a
/// project can send hints before it has any rows.
pub(super) fn wanted(state: &State) -> BTreeSet<String> {
    let catalog = state
        .snapshot
        .projects
        .iter()
        .filter(|_| state.query.is_some() && state.snapshot.selected_project.is_none())
        .map(|project| project.key.clone());
    shown(state)
        .into_iter()
        .chain(catalog)
        .filter(|key| !archived_project(state, key))
        .collect()
}

fn archived_project(state: &State, key: &str) -> bool {
    state
        .snapshot
        .projects
        .iter()
        .any(|project| project.key.eq_ignore_ascii_case(key) && project.archived_at.is_some())
}

/// Whether the hint touches the open issue and the shown list. Collaboration
/// writes (comments, threads, attachments, links, summaries, documents and
/// reviews) keep the issue's version, so a hint is never skipped by version:
/// replies older than what is held are dropped when they land instead.
pub(super) fn affects(state: &State, event: &IssueChanged) -> (bool, bool) {
    (open_issue(state, event), list(state, event))
}

fn same(id: &str, identifier: &str, event: &IssueChanged) -> bool {
    id == event.issue_id || identifier.eq_ignore_ascii_case(&event.identifier)
}

fn open_issue(state: &State, event: &IssueChanged) -> bool {
    let Some(issue) = state
        .snapshot
        .issue
        .as_ref()
        .filter(|issue| issue.profile_id == crate::PROFILE_ID)
    else {
        return false;
    };
    let (id, identifier) = issue
        .detail
        .as_ref()
        .map(|detail| (detail.fields.id.as_str(), detail.fields.identifier.as_str()))
        .unwrap_or((&issue.identifier, &issue.identifier));
    let parent = event
        .parent_identifier
        .as_deref()
        .is_some_and(|parent| parent.eq_ignore_ascii_case(identifier));
    let mut beside = issue.detail.iter().flat_map(beside);
    parent || same(id, identifier, event) || beside.any(|(id, name)| same(id, name, event))
}

/// The issues that an open one shows beside itself, as ID and identifier.
fn beside(detail: &IssueDetail) -> impl Iterator<Item = (&str, &str)> {
    let children = detail.children.iter().flat_map(|page| &page.items);
    let relations = detail.relations.iter().flat_map(|page| &page.items);
    let rows = children.chain(relations.map(|relation| &relation.issue));
    let parent = detail.parent.iter();
    rows.map(|row| (row.fields.id.as_str(), row.fields.identifier.as_str()))
        .chain(parent.map(|parent| (parent.id.as_str(), parent.identifier.as_str())))
}

/// Whether the open issue shows one beside it that the stream of `projects`
/// tells nothing of, as it is in another project.
pub(super) fn beside_others(state: &State, projects: &BTreeSet<String>) -> bool {
    let issue = state.snapshot.issue.iter();
    let mut beside = issue.flat_map(|issue| &issue.detail).flat_map(beside);
    beside.any(|(_, identifier)| {
        let key = identifier.rsplit_once('-').map(|(key, _)| key);
        key.is_none_or(|key| !projects.contains(key))
    })
}

fn list(state: &State, event: &IssueChanged) -> bool {
    if state.query.is_none() {
        return false;
    }
    let mut rows = state
        .snapshot
        .list
        .iter()
        .flat_map(|list| &list.groups)
        .flat_map(|group| &group.items);
    rows.any(|row| same(&row.fields.id, &row.fields.identifier, event))
        || state
            .snapshot
            .selected_project
            .as_deref()
            .is_none_or(|project| project.eq_ignore_ascii_case(&event.project_key))
}

/// A ready event or hint can arrive before the first detail has landed.
pub(super) fn update_issue(shared: &Shared, state: &mut State) {
    if state.snapshot.issue.as_ref().is_some_and(|issue| {
        issue.profile_id == crate::PROFILE_ID && issue.status == IssueStatus::Loading
    }) {
        state.live_reads.issue_after_load = Some(state.issue_key());
    } else {
        reread_issue(shared, state);
    }
}

/// Reads the open issue again when it is loaded, keeping what is shown.
/// While a read is out, one trailing read is owed instead.
pub(in crate::hub) fn reread_issue(shared: &Shared, state: &mut State) {
    let identifier = state
        .snapshot
        .issue
        .as_ref()
        .filter(|issue| {
            issue.profile_id == crate::PROFILE_ID && issue.status == IssueStatus::Loaded
        })
        .map(|issue| issue.identifier.clone());
    let key = state.issue_key();
    if let Some(identifier) = identifier
        && state.live_reads.issue.begin(key, Instant::now())
    {
        enqueue(shared, state, Task::Recheck(identifier));
    }
}

/// Reads the list head again, keeping the rows paged in below it.
/// While a read is out, one trailing read is owed instead.
pub(in crate::hub) fn reread_list(shared: &Shared, state: &mut State) {
    let key = state.list_key();
    if state.snapshot.list_loading {
        state.live_reads.list_after_load = Some(key);
        return;
    }
    if state.snapshot.list.is_none() {
        return;
    }
    if let Some(query) = state.query.clone()
        && state.live_reads.list.begin(key, Instant::now())
    {
        enqueue(shared, state, Task::ListHead(query));
    }
}

#[cfg(test)]
mod tests {
    use super::{beside_others, open_issue, wanted};
    use crate::hub::{IssueSnapshot, IssueStatus, State};
    use serde_json::json;
    use std::collections::BTreeSet;

    #[test]
    fn the_open_issues_project_is_joined_beside_the_selected_one() {
        let mut state = State::new("http://127.0.0.1/api", "Fixture");
        state.snapshot.selected_project = Some("OPS".into());
        assert_eq!(wanted(&state), BTreeSet::from(["OPS".to_owned()]));
        let mut value = crate::tests::detail("1");
        value["projectKey"] = "SUB".into();
        let mut issue = IssueSnapshot::new("SUB-1", crate::PROFILE_ID, IssueStatus::Loaded);
        issue.detail = Some(serde_json::from_value(value).unwrap());
        state.snapshot.issue = Some(issue);
        assert_eq!(
            wanted(&state),
            BTreeSet::from(["OPS".to_owned(), "SUB".to_owned()])
        );
    }

    /// Shows SUB-1 with a sub-issue, a blocker and a parent in other projects.
    fn among_others() -> State {
        let mut state = State::new("http://127.0.0.1/api", "Fixture");
        let other = |id: &str, identifier: &str| {
            let mut row = crate::tests::row(id);
            row["identifier"] = identifier.into();
            row["kind"] = "blockedBy".into();
            row
        };
        let mut detail = crate::tests::detail("1");
        detail["children"]["items"] = json!([other("2", "WEB-2")]);
        detail["relations"]["items"] = json!([other("3", "NAV-3")]);
        detail["parent"] = json!({"id":"4","identifier":"OPS-4","title":"Parent","summary":null,
            "type":"tracker","state":detail["state"],"archived":false});
        let mut issue = IssueSnapshot::new("SUB-1", crate::PROFILE_ID, IssueStatus::Loaded);
        issue.detail = Some(serde_json::from_value(detail).unwrap());
        state.snapshot.issue = Some(issue);
        state
    }

    #[test]
    fn a_hint_for_any_issue_that_the_open_one_shows_touches_it() {
        let state = among_others();
        let touches = |id: &str, identifier: &str, parent: Option<&str>| {
            let event = json!({"projectKey":"OPS","issueId":id,"identifier":identifier,
                "parentIdentifier":parent,"version":4});
            open_issue(&state, &serde_json::from_value(event).unwrap())
        };
        assert!(touches("1", "SUB-1", None));
        assert!(touches("9", "OPS-9", Some("SUB-1")), "a new sub-issue");
        // One that moved to another parent and project keeps its ID.
        assert!(touches("2", "OPS-7", Some("OPS-5")));
        assert!(touches("3", "NAV-3", None), "what blocks it");
        assert!(touches("4", "OPS-4", None), "its parent");
        assert!(!touches("9", "OPS-9", Some("OPS-5")));
    }

    #[test]
    fn the_issues_beside_the_open_one_are_told_of_only_if_their_projects_are_followed() {
        let mut state = among_others();
        let others = |state: &State, keys: &[&str]| {
            beside_others(state, &keys.iter().map(|key| (*key).to_owned()).collect())
        };
        assert!(!others(&state, &["NAV", "OPS", "SUB", "WEB"]));
        for some in [["NAV", "OPS"], ["NAV", "WEB"], ["OPS", "WEB"]] {
            assert!(others(&state, &some), "{some:?}");
        }
        assert_eq!(wanted(&state), BTreeSet::from(["SUB".to_owned()]));
        let issue = state.snapshot.issue.as_mut().unwrap();
        let parent = issue.detail.as_mut().unwrap().parent.as_mut().unwrap();
        parent.identifier = "unnumbered".into();
        assert!(others(&state, &["NAV", "OPS", "SUB", "WEB"]));
        state.snapshot.issue = None;
        assert!(!others(&state, &[]));
    }
}

/// An update stream accepts at most 64 projects. Keep the open issue and
/// selected project first so they continue to receive updates.
pub(super) fn bounded(projects: BTreeSet<String>, state: &State) -> BTreeSet<String> {
    if projects.len() <= crate::live::MAX_PROJECTS {
        return projects;
    }
    let open = state
        .snapshot
        .issue
        .as_ref()
        .and_then(|issue| issue.detail.as_ref())
        .map(|detail| detail.fields.project_key.clone());
    let first: Vec<String> = open
        .into_iter()
        .chain(state.snapshot.selected_project.clone())
        .filter(|key| projects.contains(key))
        .collect();
    first
        .iter()
        .cloned()
        .chain(projects.into_iter().filter(|key| !first.contains(key)))
        .take(crate::live::MAX_PROJECTS)
        .collect()
}

#[cfg(test)]
mod bounds_tests {
    use super::{bounded, covers, wanted};
    use std::collections::BTreeSet;

    #[test]
    fn a_stream_keeps_the_chosen_project_within_the_limit() {
        let mut state = crate::hub::State::new("http://127.0.0.1:9/api", "NETT");
        state.snapshot.selected_project = Some("ZZ99".into());
        let mut keys: BTreeSet<String> = (0..70).map(|n| format!("T{n:02}")).collect();
        keys.insert("ZZ99".into());
        let followed = bounded(keys, &state);
        assert_eq!(followed.len(), 64);
        assert!(
            followed.contains("ZZ99"),
            "the chosen team is always followed"
        );
        let few: BTreeSet<String> = ["OPS".into(), "WEB".into()].into();
        assert_eq!(bounded(few.clone(), &state), few);
    }

    #[test]
    fn a_stream_tells_of_as_many_projects_as_it_can_follow_and_not_of_one_more() {
        let mut state = crate::hub::State::new("http://127.0.0.1:9/api", "Fixture");
        state.query = Some(crate::ListQuery::default());
        for (count, told) in [(64, true), (65, false)] {
            let project = |n| {
                serde_json::json!({"id":format!("{n}"),"key":format!("P{n}"),"name":"Example",
                    "defaultStateId":"1"})
            };
            let projects = (0..count).map(project).collect();
            state.install_projects(serde_json::from_value(projects).unwrap());
            let followed = bounded(wanted(&state), &state);
            assert_eq!(covers(&state, &followed), told, "{count}");
        }
    }
}
