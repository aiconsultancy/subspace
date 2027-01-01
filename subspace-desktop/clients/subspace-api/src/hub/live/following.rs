//! Which projects the stream follows, and whether they are all that shows.
use crate::{hub::State, model::IssueDetail};
use std::collections::BTreeSet;

/// The issues that an open one shows beside itself, as ID and identifier.
pub(super) fn beside(detail: &IssueDetail) -> impl Iterator<Item = (&str, &str)> {
    let children = detail.children.iter().flat_map(|page| &page.items);
    let relations = detail.relations.iter().flat_map(|page| &page.items);
    let rows = children.chain(relations.map(|relation| &relation.issue));
    let parent = detail.parent.iter();
    rows.map(|row| (row.fields.id.as_str(), row.fields.identifier.as_str()))
        .chain(parent.map(|parent| (parent.id.as_str(), parent.identifier.as_str())))
}

/// The projects of what shows: the selected one or those of the rows, the open
/// issue's, and those of the issues beside it. The API refuses a stream for a
/// project that the catalogue does not list as live.
fn shown(state: &State) -> BTreeSet<String> {
    let detail = state
        .snapshot
        .issue
        .as_ref()
        .and_then(|issue| issue.detail.as_ref());
    let open = detail.map(|detail| detail.fields.project_key.clone());
    let live = |key: &str| {
        let mut projects = state.snapshot.projects.iter();
        projects.any(|project| project.key == key && project.archived_at.is_none())
    };
    let keys = detail.into_iter().flat_map(beside);
    let beside = keys
        .filter_map(|(_, identifier)| Some(identifier.rsplit_once('-')?.0))
        .filter(|key| live(key))
        .map(str::to_owned);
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
    listed.into_iter().chain(open).chain(beside).collect()
}

/// Whether the stream of `projects` tells of everything that shows. It tells
/// nothing of an archived project, and a full one can leave others out.
pub(super) fn covers(state: &State, projects: &BTreeSet<String>) -> bool {
    projects.len() < crate::live::MAX_PROJECTS && shown(state).is_subset(projects)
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
pub(in crate::hub::live) mod tests {
    use super::{bounded, covers, wanted};
    use crate::hub::{IssueSnapshot, IssueStatus, State};
    use serde_json::json;
    use std::collections::BTreeSet;

    /// Shows OPS, and SUB-1 open with a sub-issue, a blocker and a parent that
    /// are each in another project.
    pub(in crate::hub::live) fn showing() -> State {
        let mut state = State::new("http://127.0.0.1/api", "Fixture");
        let project = |key: &str, archived: Option<&str>| json!({"id":key,"key":key,"name":key,"defaultStateId":"1","archivedAt":archived});
        let projects = ["OPS", "SUB", "WEB", "NAV"].map(|key| project(key, None));
        let archived = project("OLD", Some("2026-11-18T12:00:00Z"));
        let projects = projects.into_iter().chain([archived]);
        state.install_projects(serde_json::from_value(projects.collect()).unwrap());
        state.snapshot.selected_project = Some("OPS".into());
        let other = |id: &str, identifier: &str| {
            let mut row = crate::tests::row(id);
            row["identifier"] = identifier.into();
            row
        };
        let mut blocker = other("3", "NAV-3");
        blocker["kind"] = "blockedBy".into();
        let mut detail = crate::tests::detail("1");
        detail["projectKey"] = "SUB".into();
        detail["children"]["items"] = json!([other("2", "WEB-2"), other("5", "OLD-5")]);
        detail["relations"]["items"] = json!([blocker]);
        detail["parent"] = json!({"id":"4","identifier":"GONE-4","title":"Parent","summary":null,
            "type":"tracker","state":detail["state"],"archived":false});
        let mut issue = IssueSnapshot::new("SUB-1", crate::PROFILE_ID, IssueStatus::Loaded);
        issue.detail = Some(serde_json::from_value(detail).unwrap());
        state.snapshot.issue = Some(issue);
        state
    }

    #[test]
    fn the_open_issue_joins_its_project_and_the_live_ones_of_the_issues_beside_it() {
        let mut state = showing();
        let keys = |keys: &[&str]| -> BTreeSet<String> {
            keys.iter().map(|key| (*key).to_owned()).collect()
        };
        // The API refuses a stream for OLD and for GONE.
        assert_eq!(wanted(&state), keys(&["NAV", "OPS", "SUB", "WEB"]));
        assert!(covers(&state, &wanted(&state)));
        assert!(!covers(&state, &keys(&["NAV", "OPS", "SUB"])));
        state.snapshot.issue = None;
        assert_eq!(wanted(&state), keys(&["OPS"]));
    }

    #[test]
    fn a_stream_keeps_the_chosen_project_within_the_limit() {
        let mut state = State::new("http://127.0.0.1:9/api", "NETT");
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
}
