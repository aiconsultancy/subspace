//! The `tasks` action's filters, parsed from the tool's input.

use crate::filters::Filters;
use crate::model::{Kind, StateGroup};

pub(super) fn parse_filters(
    kind: Option<String>,
    state: Option<String>,
    repo: Option<String>,
) -> Result<Filters, String> {
    Ok(Filters {
        kind: parse_kind(kind)?,
        group: parse_state(state)?,
        repo: parse_repo(repo)?,
    })
}

fn parse_kind(kind: Option<String>) -> Result<Option<Kind>, String> {
    match nonempty(kind) {
        None => Ok(None),
        Some(value) => Kind::from_id(&value)
            .map(Some)
            .ok_or_else(|| format!("Unknown kind {value}.")),
    }
}

fn parse_state(state: Option<String>) -> Result<Option<StateGroup>, String> {
    match nonempty(state) {
        None => Ok(None),
        Some(value) => StateGroup::from_id(&value)
            .map(Some)
            .ok_or_else(|| format!("Unknown state {value}.")),
    }
}

fn parse_repo(repo: Option<String>) -> Result<Option<String>, String> {
    match nonempty(repo) {
        None => Ok(None),
        Some(value) => {
            subspace_framework::client_github::validate::check_repo(&value)
                .map_err(|error| error.to_string())?;
            Ok(Some(value))
        }
    }
}

fn nonempty(value: Option<String>) -> Option<String> {
    value.and_then(|value| {
        let trimmed = value.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_owned())
    })
}
