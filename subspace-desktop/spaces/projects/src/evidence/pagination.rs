use std::collections::{HashMap, HashSet};

use subspace_api_client::{
    Client, Error,
    project_evidence::{
        ProjectEvidence, ProjectEvidenceGroup, ProjectEvidenceQuery, ProjectEvidenceSummary,
    },
};

use super::Filters;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Read {
    First,
    Refresh(usize),
    More(String),
}

pub(super) enum ReadResult {
    Loaded(Pages),
    Restart,
    Unsupported,
}

pub(super) struct Snapshot {
    groups: Vec<ProjectEvidenceGroup>,
    summary: ProjectEvidenceSummary,
}

impl From<&ProjectEvidence> for Snapshot {
    fn from(report: &ProjectEvidence) -> Self {
        Self {
            groups: report.groups.clone(),
            summary: report.summary.clone(),
        }
    }
}

pub(super) struct Pages {
    pub(super) report: ProjectEvidence,
    pub(super) cursors: HashSet<String>,
}

impl Pages {
    pub(super) fn first(report: ProjectEvidence) -> Self {
        Self {
            report,
            cursors: HashSet::new(),
        }
    }

    pub(super) fn page_count(&self) -> usize {
        1 + self.cursors.len()
    }

    pub(super) fn accepts(&self, cursor: &str, next: &ProjectEvidence) -> bool {
        next.next_cursor
            .as_deref()
            .is_none_or(|next| next != cursor && !self.cursors.contains(next))
    }

    pub(super) fn append(mut self, cursor: String, next: ProjectEvidence) -> Self {
        let rows = &mut self.report.items;
        let mut positions: HashMap<_, _> = rows
            .iter()
            .enumerate()
            .map(|(index, row)| (row.id.clone(), index))
            .collect();
        for row in next.items {
            let index = *positions.entry(row.id.clone()).or_insert(rows.len());
            if let Some(previous) = rows.get_mut(index) {
                *previous = row;
            } else {
                rows.push(row);
            }
        }
        self.report.next_cursor = next.next_cursor;
        self.cursors.insert(cursor);
        self
    }
}

impl Read {
    pub(super) fn fetch(
        self,
        client: &Client,
        project: &str,
        filters: Filters,
        snapshot: Option<Snapshot>,
    ) -> Result<ReadResult, Error> {
        let mut query = ProjectEvidenceQuery::default();
        query.group_by = filters.group_by;
        query.state = filters.state;
        self.read_with(snapshot, |cursor| {
            query.page.cursor = cursor;
            client.project_evidence(project, &query)
        })
    }

    pub(super) fn read_with(
        self,
        snapshot: Option<Snapshot>,
        fetch: impl FnMut(Option<String>) -> Result<Option<ProjectEvidence>, Error>,
    ) -> Result<ReadResult, Error> {
        match self {
            Self::First => read_pages(None, 1, None, fetch),
            Self::Refresh(pages) => read_pages(None, pages, snapshot, fetch),
            Self::More(cursor) => read_pages(Some(cursor), 1, snapshot, fetch),
        }
    }
}

fn read_pages(
    cursor: Option<String>,
    pages: usize,
    snapshot: Option<Snapshot>,
    mut fetch: impl FnMut(Option<String>) -> Result<Option<ProjectEvidence>, Error>,
) -> Result<ReadResult, Error> {
    let Some(first) = fetch(cursor)? else {
        return Ok(ReadResult::Unsupported);
    };
    if snapshot.is_some_and(|snapshot| {
        snapshot.groups != first.groups || snapshot.summary != first.summary
    }) {
        return Ok(ReadResult::Restart);
    }
    let mut loaded = Pages::first(first);
    for _ in 1..pages {
        let Some(cursor) = loaded.report.next_cursor.clone() else {
            break;
        };
        let Some(next) = fetch(Some(cursor.clone()))? else {
            return Ok(ReadResult::Unsupported);
        };
        if loaded.report.groups != next.groups || loaded.report.summary != next.summary {
            return Ok(ReadResult::Restart);
        }
        if !loaded.accepts(&cursor, &next) {
            return Err(Error::InvalidResponse);
        }
        loaded = loaded.append(cursor, next);
    }
    Ok(ReadResult::Loaded(loaded))
}

#[cfg(test)]
mod tests;
