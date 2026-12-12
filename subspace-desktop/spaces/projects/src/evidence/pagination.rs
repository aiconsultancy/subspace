use std::collections::{HashMap, HashSet};

use subspace_api_client::{
    Error,
    project_evidence::{ProjectEvidence, ProjectEvidenceRead},
};

pub(super) type PageResponse = Result<ProjectEvidenceRead, Error>;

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
        self.report.groups = next.groups;
        self.report.summary = next.summary;
        self.report.next_cursor = next.next_cursor;
        self.cursors.insert(cursor);
        self
    }
}

impl Read {
    pub(super) async fn read_with<F: Future<Output = PageResponse>>(
        self,
        restoring_row: bool,
        mut fetch: impl FnMut(Option<String>) -> F,
    ) -> Result<ReadResult, Error> {
        match self {
            Self::First => read_prefix(1, restoring_row, fetch).await,
            Self::Refresh(pages) => read_prefix(pages, restoring_row, fetch).await,
            Self::More(cursor) => match fetch(Some(cursor)).await? {
                ProjectEvidenceRead::Page(page) => Ok(ReadResult::Loaded(Pages::first(page))),
                ProjectEvidenceRead::Unsupported => Ok(ReadResult::Unsupported),
                ProjectEvidenceRead::StaleCursor => Ok(ReadResult::Restart),
            },
        }
    }
}

async fn read_prefix<F: Future<Output = PageResponse>>(
    depth: usize,
    restoring_row: bool,
    mut fetch: impl FnMut(Option<String>) -> F,
) -> Result<ReadResult, Error> {
    let mut can_restart = true;
    'refresh: loop {
        let first = match fetch(None).await? {
            ProjectEvidenceRead::Page(page) => page,
            ProjectEvidenceRead::Unsupported => return Ok(ReadResult::Unsupported),
            ProjectEvidenceRead::StaleCursor => return Err(Error::InvalidResponse),
        };
        let mut loaded = Pages::first(first);
        for _ in 1..depth {
            let Some(cursor) = loaded.report.next_cursor.clone() else {
                break;
            };
            let next = match fetch(Some(cursor.clone())).await? {
                ProjectEvidenceRead::Page(page) => page,
                ProjectEvidenceRead::Unsupported => return Ok(ReadResult::Unsupported),
                // Back shares its restart budget with subsequent continuation reads.
                ProjectEvidenceRead::StaleCursor if restoring_row => {
                    return Ok(ReadResult::Restart);
                }
                ProjectEvidenceRead::StaleCursor if std::mem::take(&mut can_restart) => {
                    continue 'refresh;
                }
                // Keep the new consistent prefix and its last valid cursor.
                ProjectEvidenceRead::StaleCursor => break,
            };
            if !loaded.accepts(&cursor, &next) {
                return Err(Error::InvalidResponse);
            }
            loaded = loaded.append(cursor, next);
        }
        return Ok(ReadResult::Loaded(loaded));
    }
}

#[cfg(test)]
mod tests;
