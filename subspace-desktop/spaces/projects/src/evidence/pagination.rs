use std::collections::{HashMap, HashSet};

use subspace_api_client::{
    Error,
    project_evidence::{ProjectEvidence, ProjectEvidenceGroup, ProjectEvidenceSummary},
};

pub(super) type PageResponse = Result<Option<ProjectEvidence>, Error>;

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

impl Snapshot {
    fn matches(&self, page: &ProjectEvidence) -> bool {
        self.groups == page.groups && self.summary == page.summary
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
    pub(super) async fn read_with<F: Future<Output = PageResponse>>(
        self,
        snapshot: Option<Snapshot>,
        restoring_row: bool,
        mut fetch: impl FnMut(Option<String>) -> F,
    ) -> Result<ReadResult, Error> {
        let mut fetch = |cursor| {
            let request = fetch(cursor);
            async move { request.await?.map(validate_page).transpose() }
        };
        match self {
            Self::First => read_prefix(1, restoring_row, fetch).await,
            Self::Refresh(pages) => read_prefix(pages, restoring_row, fetch).await,
            Self::More(cursor) => {
                let snapshot = snapshot.ok_or(Error::InvalidResponse)?;
                let Some(page) = fetch(Some(cursor)).await? else {
                    return Ok(ReadResult::Unsupported);
                };
                if snapshot.matches(&page) {
                    Ok(ReadResult::Loaded(Pages::first(page)))
                } else {
                    Ok(ReadResult::Restart)
                }
            }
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
        let Some(first) = fetch(None).await? else {
            return Ok(ReadResult::Unsupported);
        };
        let snapshot = Snapshot::from(&first);
        let mut loaded = Pages::first(first);
        for _ in 1..depth {
            let Some(cursor) = loaded.report.next_cursor.clone() else {
                break;
            };
            let Some(next) = fetch(Some(cursor.clone())).await? else {
                return Ok(ReadResult::Unsupported);
            };
            match (snapshot.matches(&next), restoring_row) {
                (true, _) => {}
                // Back shares its restart budget with subsequent continuation reads.
                (false, true) => return Ok(ReadResult::Restart),
                (false, false) if std::mem::take(&mut can_restart) => continue 'refresh,
                // Keep the new consistent prefix and its last valid cursor.
                (false, false) => break,
            }
            if !loaded.accepts(&cursor, &next) {
                return Err(Error::InvalidResponse);
            }
            loaded = loaded.append(cursor, next);
        }
        return Ok(ReadResult::Loaded(loaded));
    }
}

fn validate_page(page: ProjectEvidence) -> Result<ProjectEvidence, Error> {
    let groups: HashSet<_> = page.groups.iter().map(|group| group.key.as_str()).collect();
    let covers_rows = page
        .items
        .iter()
        .all(|row| groups.contains(row.group_key.as_str()));
    covers_rows.then_some(page).ok_or(Error::InvalidResponse)
}

#[cfg(test)]
mod tests;
