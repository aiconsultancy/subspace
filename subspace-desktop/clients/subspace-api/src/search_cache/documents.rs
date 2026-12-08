//! Search text comes from the same typed records that the Spaces render.

use subspace_framework::search::Document;

use crate::model::{DecisionDetail, DecisionListItem, IssueFields};
use crate::projects::{Milestone, PlanningProject};

const TITLE_BYTES: usize = 1024;
const SEARCHABLE_BODY_BYTES: usize = 8192;

/// Bounds indexed text with an explicit truncation marker. The search service
/// has no text helper of its own; the desktop's `search_adapter` depends on
/// GPUI, so its `bounded_text` cannot be used here.
fn bounded_text(text: String, limit: usize, marker: &str) -> String {
    if text.len() <= limit {
        return text;
    }
    let mut end = limit.saturating_sub(marker.len());
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}{marker}", &text[..end])
}

pub(crate) struct Entry {
    pub id: String,
    pub stamp: String,
    title: String,
    body: String,
    kind: &'static str,
    parent: Option<String>,
}

impl Entry {
    pub(super) fn document(self, payload: String) -> Document {
        Document {
            navigation: self.id.clone(),
            id: self.id,
            title: bounded_text(self.title, TITLE_BYTES, "…"),
            body: bounded_text(self.body, SEARCHABLE_BODY_BYTES, "…"),
            kind: self.kind.into(),
            metadata: self.stamp,
            parent_id: self.parent,
            refreshed_at: chrono::Utc::now().timestamp(),
            url: None,
            payload: Some(payload),
        }
    }
}

pub(crate) fn issue(fields: &IssueFields, description: Option<&str>) -> Entry {
    Entry {
        id: fields.identifier.to_ascii_uppercase(),
        title: format!("{} · {}", fields.identifier, fields.title),
        body: join([fields.summary.as_deref(), description]),
        stamp: fields.updated_at.clone(),
        kind: "issue",
        parent: fields.parent_id.clone(),
    }
}

pub(crate) fn decision(item: &DecisionListItem, detail: Option<&DecisionDetail>) -> Entry {
    let title = item.identifier.as_ref().map_or_else(
        || item.title.clone(),
        |identifier| format!("{identifier} · {}", item.title),
    );
    let tags = item.tags.join(" ");
    Entry {
        id: item.id.clone(),
        title,
        body: detail.map_or_else(
            || tags.clone(),
            |detail| {
                join([
                    Some(tags.as_str()),
                    Some(detail.decision.as_str()),
                    Some(detail.context.as_str()),
                    Some(detail.why.as_str()),
                    Some(detail.implications.as_str()),
                    Some(detail.alternatives.as_str()),
                ])
            },
        ),
        stamp: item.updated_at.clone(),
        kind: "decision",
        parent: Some(item.project_id.clone()),
    }
}

pub(crate) fn planning_project(project: &PlanningProject) -> Entry {
    Entry {
        id: project.id.clone(),
        title: project.key.as_ref().map_or_else(
            || project.name.clone(),
            |key| format!("{key} · {}", project.name),
        ),
        body: project.description.clone().unwrap_or_default(),
        stamp: project
            .version
            .map_or_else(String::new, |version| version.to_string()),
        kind: "project",
        parent: project.initiative_id.clone(),
    }
}

pub(crate) fn milestone(project: &str, milestone: &Milestone) -> Entry {
    Entry {
        id: milestone.id.clone(),
        title: milestone.name.clone(),
        body: milestone.description.clone().unwrap_or_default(),
        stamp: milestone.version.to_string(),
        kind: "milestone",
        parent: Some(project.into()),
    }
}

fn join<'a>(parts: impl IntoIterator<Item = Option<&'a str>>) -> String {
    parts.into_iter().flatten().collect::<Vec<_>>().join("\n\n")
}
