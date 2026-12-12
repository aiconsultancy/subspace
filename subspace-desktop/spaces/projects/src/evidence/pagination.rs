use std::collections::HashSet;

use subspace_api_client::{
    Client, Error,
    project_evidence::{ProjectEvidence, ProjectEvidenceGroup, ProjectEvidenceQuery},
};

use super::Filters;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Read {
    Refresh(usize),
    More(String),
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

    pub(super) fn len(&self) -> usize {
        1 + self.cursors.len()
    }

    pub(super) fn accepts(&self, cursor: &str, next: &ProjectEvidence) -> bool {
        next.next_cursor
            .as_deref()
            .is_none_or(|next| next != cursor && !self.cursors.contains(next))
    }

    pub(super) fn append(mut self, cursor: String, next: ProjectEvidence) -> Self {
        self.report = merge_pages(self.report, next);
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
    ) -> Result<Option<Pages>, Error> {
        let mut query = ProjectEvidenceQuery::default();
        query.group_by = filters.group_by;
        query.state = filters.state;
        let pages = match self {
            Self::Refresh(pages) => pages,
            Self::More(cursor) => {
                query.page.cursor = Some(cursor);
                1
            }
        };
        read_pages(client, project, query, pages)
    }
}

fn read_pages(
    client: &Client,
    project: &str,
    mut query: ProjectEvidenceQuery,
    pages: usize,
) -> Result<Option<Pages>, Error> {
    let Some(first) = client.project_evidence(project, &query)? else {
        return Ok(None);
    };
    let mut loaded = Pages::first(first);
    for _ in 1..pages {
        let Some(cursor) = loaded.report.next_cursor.clone() else {
            break;
        };
        query.page.cursor = Some(cursor.clone());
        let Some(next) = client.project_evidence(project, &query)? else {
            return Ok(None);
        };
        if !loaded.accepts(&cursor, &next) {
            return Err(Error::InvalidResponse);
        }
        loaded = loaded.append(cursor, next);
    }
    Ok(Some(loaded))
}

/// Totals and the cursor describe the newest page's snapshot of the query.
fn merge_pages(mut previous: ProjectEvidence, next: ProjectEvidence) -> ProjectEvidence {
    let mut known: HashSet<_> = previous.items.iter().map(|row| row.id.clone()).collect();
    previous.items.extend(
        next.items
            .into_iter()
            .filter(|row| known.insert(row.id.clone())),
    );
    merge_groups(&mut previous.groups, next.groups);
    previous.summary = next.summary;
    previous.next_cursor = next.next_cursor;
    previous
}

fn merge_groups(groups: &mut Vec<ProjectEvidenceGroup>, incoming: Vec<ProjectEvidenceGroup>) {
    // Place new groups before their next known neighbour in the API's order.
    // Known groups keep their relative order, including across sparse pages.
    let mut insert_at = groups.len();
    for group in incoming.into_iter().rev() {
        if let Some(index) = groups.iter().position(|known| known.key == group.key) {
            groups[index] = group;
            insert_at = index;
        } else {
            groups.insert(insert_at, group);
        }
    }
}

#[cfg(test)]
mod tests;
