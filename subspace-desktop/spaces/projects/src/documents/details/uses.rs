//! The projects and issues that use a document.

use std::collections::HashMap;

use subspace_api_client::{
    Client, Error, PageRequest, documents::DocumentUse, model::StateSummary,
};
use subspace_framework::dashboard::Tone;
use subspace_framework::lucide::{IconName, SvgIcon};

/// How many issues show at first, and with each Show more. The state of each
/// is a read of its own.
const STEP: usize = 10;

/// Projects first, then issues, each in the service's order.
#[derive(Default)]
pub(super) struct Uses {
    pub(super) projects: Vec<DocumentUse>,
    issues: Vec<IssueUse>,
    shown: usize,
    /// What a read said of an issue, by its key.
    states: HashMap<String, StateSummary>,
}

pub(super) struct IssueUse {
    pub(super) key: String,
    pub(super) title: String,
}

impl Uses {
    pub(super) fn read(client: &Client, document: &str) -> Result<Self, Error> {
        let mut uses = Self {
            shown: STEP,
            ..Self::default()
        };
        let mut request = PageRequest::default();
        loop {
            let page = client.document_uses(document, &request)?;
            for item in page.items {
                match item.target.kind.as_str() {
                    "project" => uses.projects.push(item),
                    "issue" => uses.issues.push(IssueUse::new(item)),
                    _ => {}
                }
            }
            if page.next_cursor.is_none() {
                return Ok(uses);
            }
            if page.next_cursor == request.cursor {
                return Err(Error::InvalidResponse);
            }
            request.cursor = page.next_cursor;
        }
    }

    /// Goes on from what showed before.
    pub(super) fn replacing(mut self, before: Option<Self>) -> Self {
        if let Some(before) = before {
            self.shown = before.shown;
            self.states = before.states;
        }
        self
    }

    pub(super) fn is_empty(&self) -> bool {
        self.projects.is_empty() && self.issues.is_empty()
    }

    pub(super) fn shown_issues(&self) -> impl Iterator<Item = (&IssueUse, Option<&StateSummary>)> {
        let shown = self.issues.iter().take(self.shown);
        shown.map(|issue| (issue, self.states.get(&issue.key)))
    }

    pub(super) fn shown_keys(&self) -> Vec<String> {
        let shown = self.issues.iter().take(self.shown);
        shown.map(|issue| issue.key.clone()).collect()
    }

    pub(super) fn has_more(&self) -> bool {
        self.issues.len() > self.shown
    }

    /// Shows the next issues, and returns their keys.
    pub(super) fn show_more(&mut self) -> Vec<String> {
        let next = self.issues.iter().skip(self.shown).take(STEP);
        let keys = next.map(|issue| issue.key.clone()).collect();
        self.shown += STEP;
        keys
    }

    pub(super) fn set_state(&mut self, key: String, state: StateSummary) {
        self.states.insert(key, state);
    }
}

impl IssueUse {
    /// The service labels an issue `KEY-12: Its title`.
    fn new(item: DocumentUse) -> Self {
        let (key, title) = match item.label.split_once(": ") {
            Some((key, title)) => (key.to_owned(), title.to_owned()),
            None => (item.target.id, item.label),
        };
        Self { key, title }
    }
}

/// The glyph of an issue's state, as Issues draws it.
pub(super) fn state_glyph(state: Option<&StateSummary>) -> (SvgIcon, Tone) {
    match state.map(|state| state.kind.as_str()) {
        Some("triage") => (IconName::CircleDotDashed, Tone::Orange),
        Some("backlog") => (IconName::CircleDashed, Tone::Muted),
        Some("unstarted") => (IconName::Circle, Tone::Fg),
        Some("started") => (IconName::Contrast, Tone::Yellow),
        Some("completed") => (IconName::CircleCheck, Tone::Accent),
        Some("canceled") => (IconName::CircleX, Tone::Muted),
        Some("duplicate") => (IconName::CircleSlash, Tone::Muted),
        _ => (IconName::Circle, Tone::Muted),
    }
}
