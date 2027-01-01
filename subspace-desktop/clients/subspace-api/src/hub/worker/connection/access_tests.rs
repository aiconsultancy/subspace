//! What a new read of the access does to the one held.
use super::{Access, AccessCatalogue, compare_access, same_project_access};
use crate::{
    Error,
    hub::state::State,
    model::{Me, Project},
};
use serde_json::json;

fn project(editable: bool) -> Project {
    serde_json::from_value(json!({
        "id": "project-fixture",
        "key": "FIX",
        "name": "Fixture project",
        "defaultStateId": "todo",
        "access": { "source": "direct", "canEditWork": editable }
    }))
    .unwrap()
}

fn person(user: &str, mode: &str, status: &str) -> Me {
    serde_json::from_value(json!({
        "userId": user, "kind": "human", "displayName": "Fixture",
        "initiativeAccessMode": mode, "accessStatus": status
    }))
    .unwrap()
}

fn limited() -> Me {
    person("first", "scoped", "available")
}

fn everywhere() -> Me {
    person("first", "organisation", "available")
}

fn catalogue(editable: bool) -> AccessCatalogue {
    AccessCatalogue {
        projects: vec![project(editable)],
        initiatives: Default::default(),
    }
}

/// What `held` becomes after a read that answers so.
fn after(held: Me, profile: Result<Me, Error>, fresh: Result<AccessCatalogue, Error>) -> Access {
    let mut state = State::new("https://fixture.example", "Fixture");
    state.snapshot.me = Some(held);
    state.snapshot.projects = vec![project(true)];
    compare_access(&state, &profile, fresh)
}

const PASSING: [Error; 4] = [
    Error::Network,
    Error::UnexpectedStatus(429),
    Error::UnexpectedStatus(500),
    Error::UnexpectedStatus(503),
];

#[test]
fn revalidation_detects_demotion_and_revocation() {
    let contributor = [project(true)];
    assert!(same_project_access(&contributor, &[project(true)]));
    assert!(!same_project_access(&contributor, &[project(false)]));
    assert!(!same_project_access(&contributor, &[]));
}

#[test]
fn a_failure_that_passes_keeps_the_access_of_a_confirmed_person() {
    for held in [limited, everywhere] {
        assert_eq!(after(held(), Ok(held()), Ok(catalogue(true))), Access::Same);
        for error in PASSING {
            let read = after(held(), Ok(held()), Err(error));
            assert_eq!(read, Access::Unread, "{error:?}");
        }
    }
}

#[test]
fn a_refusal_or_a_change_retires_the_access_at_once() {
    for held in [limited, everywhere] {
        for error in [Error::SignInNeeded, Error::Forbidden] {
            let read = after(held(), Ok(held()), Err(error));
            assert_eq!(read, Access::Changed, "{error:?}");
            assert_eq!(after(held(), Err(error), Err(error)), Access::Changed);
        }
        let demoted = after(held(), Ok(held()), Ok(catalogue(false)));
        assert_eq!(demoted, Access::Changed);
    }
    let waiting = || person("first", "scoped", "waitingForInitiative");
    let another = || person("second", "scoped", "available");
    for now in [everywhere, waiting, another] {
        for fresh in [Ok(catalogue(true)), Err(Error::Network)] {
            assert_eq!(after(limited(), Ok(now()), fresh), Access::Changed);
        }
    }
}

#[test]
fn limited_access_is_not_kept_without_word_of_the_person() {
    for error in PASSING {
        assert_eq!(after(limited(), Err(error), Err(error)), Access::Changed);
        assert_eq!(after(everywhere(), Err(error), Err(error)), Access::Unread);
    }
}
