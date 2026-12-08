//! Fictional Subspace API records for tests. The shared ones come from the
//! core crate's test support; people stay here because only the board's
//! views read them.

use serde_json::{Value, json};

pub(crate) use subspace_issues_core::test_support::{issue, project, row};

pub(crate) fn person(name: &str) -> Value {
    json!({"userId": format!("user-{name}"), "displayName": name, "isFormerMember": false, "kind": "human"})
}
