//! Fictional decisions, people and projects for tests, built from JSON
//! because the client's records are `#[non_exhaustive]`. The names follow
//! the approved mock-up's fixtures; none is a real person or service.

mod accounts;
mod decisions;

use std::sync::Arc;

use serde_json::json;
use subspace_api_client::Error;
use subspace_api_client::model::{Me, Project};

pub(crate) use accounts::{Accounts, OTHER_DECISION, OTHER_NAME, Who, reader_for};
pub(crate) use decisions::{answer, keeps};
pub(crate) use decisions::{detail, item, item_value, items};

use crate::load::{Answer, Directory, Lease, Leased, Plan, Reader};
use crate::words::People;

/// The signed-in person, who recorded every fixture decision.
pub(crate) const OPERATOR: &str = "user-operator";
pub(crate) const OPERATOR_NAME: &str = "local-operator";

pub(crate) fn project(key: &str, name: &str) -> Project {
    serde_json::from_value(json!({
        "id": format!("project-{key}"),
        "key": key,
        "name": name,
        "defaultStateId": "state-todo",
        "archivedAt": null,
    }))
    .unwrap()
}

pub(crate) fn projects() -> Vec<Project> {
    vec![project("NAV", "Navigation"), project("WARP", "Warp drive")]
}

/// The account's people, as the people read names them.
pub(crate) fn people() -> People {
    [
        (OPERATOR, OPERATOR_NAME),
        ("agent-lark", "aurora-lark (agent)"),
    ]
    .into_iter()
    .map(|(id, name)| (id.to_owned(), name.to_owned()))
    .collect()
}

fn project_name(key: &str) -> &'static str {
    if key == "WARP" {
        "Warp drive"
    } else {
        "Navigation"
    }
}

fn me(id: &str, name: &str) -> Me {
    serde_json::from_value(json!({"userId": id, "kind": "human", "displayName": name})).unwrap()
}

fn directory() -> Directory {
    Directory {
        me: me(OPERATOR, OPERATOR_NAME),
        projects: projects(),
        people: people(),
        human_makers: Vec::new(),
    }
}

/// A lease on an account that never changes.
fn steady() -> Lease {
    Lease::new(|| false)
}

/// Reads that answer from the fixture decisions at once.
pub(crate) fn reader() -> Reader {
    Reader {
        list: Arc::new(|plan: &Plan| Leased::Read(steady(), answer(plan))),
        detail: Arc::new(|id, _| Leased::Read(steady(), detail(id).ok_or(Error::NotFound))),
    }
}

/// Reads that fail with `error`.
pub(crate) fn failing(error: Error) -> Reader {
    Reader {
        list: Arc::new(move |plan: &Plan| Leased::Read(steady(), refused(plan, error))),
        detail: Arc::new(move |_, _| Leased::Read(steady(), Err(error))),
    }
}

fn refused(plan: &Plan, error: Error) -> Answer {
    Answer {
        directory: plan.directory.then_some(Err(error)),
        found: Err(error),
    }
}
