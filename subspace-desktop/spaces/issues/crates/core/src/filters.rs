//! Memory-only toolbar choices, applied through the hub's existing query.

use subspace_api_client::ListQuery;

pub const MAX_PRIORITY: u8 = 4;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Filters {
    pub assignees: Vec<String>,
    pub owners: Vec<String>,
    pub priorities: Vec<u8>,
    pub states: Vec<String>,
    pub state_types: Vec<String>,
    pub kind: Option<String>,
    pub due: Option<String>,
    pub archived: bool,
}

pub fn is_active(filters: &Filters) -> bool {
    filters != &Filters::default()
}

impl Filters {
    pub fn apply(&self, query: ListQuery) -> ListQuery {
        query
            .people(
                &self
                    .assignees
                    .iter()
                    .map(String::as_str)
                    .collect::<Vec<_>>(),
                &self.owners.iter().map(String::as_str).collect::<Vec<_>>(),
            )
            .priorities(&self.priorities)
            .states(&self.states.iter().map(String::as_str).collect::<Vec<_>>())
            .state_types(
                &self
                    .state_types
                    .iter()
                    .map(String::as_str)
                    .collect::<Vec<_>>(),
            )
            .kind(self.kind.as_deref())
            .due(self.due.as_deref())
            .include_archived(self.archived)
    }

    pub fn clear_status(&mut self) {
        self.states.clear();
        self.state_types.clear();
    }

    pub fn has_more(&self) -> bool {
        !self.states.is_empty()
            || !self.state_types.is_empty()
            || self.kind.is_some()
            || self.due.is_some()
            || self.archived
    }

    pub fn pick(&mut self, value: &str) {
        let (key, value) = value.split_once(':').unwrap_or((value, ""));
        match key {
            "assignee" => person(&mut self.assignees, value),
            "owner" => person(&mut self.owners, value),
            "priority" => {
                if let Ok(priority @ 0..=MAX_PRIORITY) = value.parse::<u8>() {
                    toggle(&mut self.priorities, priority);
                }
            }
            "priorities" => self.priorities.clear(),
            "state" => toggle(&mut self.states, value.to_owned()),
            "stateType" => toggle(&mut self.state_types, value.to_owned()),
            "status" => self.clear_status(),
            "type" => self.kind = optional(value),
            "due" => self.due = optional(value),
            "archived" => self.archived = !self.archived,
            _ => {}
        }
    }
}

fn person(values: &mut Vec<String>, value: &str) {
    if value.is_empty() {
        values.clear();
    } else {
        toggle(values, value.to_owned());
    }
}

fn optional(value: &str) -> Option<String> {
    (!value.is_empty()).then(|| value.to_owned())
}

fn toggle<T: PartialEq>(values: &mut Vec<T>, value: T) {
    if let Some(index) = values.iter().position(|found| *found == value) {
        values.remove(index);
    } else {
        values.push(value);
    }
}
