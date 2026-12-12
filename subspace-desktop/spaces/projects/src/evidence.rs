//! The selected project's evidence, with reads scoped to its account and filters.
mod filters;
mod navigation;
#[cfg(test)]
mod tests;
mod thumbnails;
pub(crate) mod view;

use std::collections::HashSet;

use gpui_kit::{App, Context, ScrollHandle, Task};
use subspace_api_client::{
    Client, Error,
    project_evidence::{
        ProjectEvidence, ProjectEvidenceGroupBy, ProjectEvidenceQuery, ProjectEvidenceState,
        ProjectEvidenceSummary,
    },
};

use crate::{
    Projects, Tab,
    requests::{ProjectScope, transient_read},
};

#[derive(Clone, Copy, Default, PartialEq, Eq)]
struct Filters {
    group_by: ProjectEvidenceGroupBy,
    state: ProjectEvidenceState,
}

#[derive(Default)]
pub(crate) struct Evidence {
    filters: Filters,
    page: Option<ProjectEvidence>,
    pages: usize,
    error: Option<Error>,
    availability: Availability,
    task: Option<Task<()>>,
    thumbnails: thumbnails::Thumbnails,
    restore_scroll: Option<f32>,
}

#[derive(Default, PartialEq, Eq)]
enum Availability {
    #[default]
    Unknown,
    Available,
    Unsupported,
}

enum Read {
    Refresh(usize),
    More(String),
}

impl Evidence {
    pub(crate) fn reset(&mut self, cx: &mut App) {
        self.thumbnails.clear(cx);
        *self = Self::default();
    }

    #[cfg(test)]
    pub(crate) fn seed_for_test(&mut self, page: ProjectEvidence) {
        self.apply_page(Read::Refresh(1), page);
    }

    pub(crate) fn visible(&self) -> bool {
        self.availability == Availability::Available
    }

    fn read_more(&self) -> Option<Read> {
        Some(Read::More(self.page.as_ref()?.next_cursor.clone()?))
    }

    fn apply_page(&mut self, read: Read, mut page: ProjectEvidence) {
        self.availability = Availability::Available;
        match read {
            Read::Refresh(pages) => self.pages = pages,
            Read::More(_) => {
                if let Some(previous) = &mut self.page {
                    append(&mut previous.items, std::mem::take(&mut page.items));
                    std::mem::swap(&mut page.items, &mut previous.items);
                }
                self.pages += 1;
            }
        }
        if self.page.as_ref() != Some(&page) {
            self.page = Some(page);
        }
        self.error = None;
        self.thumbnails.retry_failures();
    }

    fn fail(&mut self, error: Error, cx: &mut App) {
        self.availability = Availability::Available;
        if !transient_read(error) {
            self.page = None;
            self.thumbnails.clear(cx);
        }
        self.error = Some(error);
    }
}

// qual:allow(coupling, oi) reason: "The Projects lifecycle coordinates retained evidence with the selected project, filtering and navigation."
impl Projects {
    pub(crate) fn evidence_summary(&self) -> Option<&ProjectEvidenceSummary> {
        if self.tab != Tab::Evidence || self.milestone_pages.detail.is_some() {
            return None;
        }
        self.visible_record()?;
        self.evidence.page.as_ref().map(|page| &page.summary)
    }

    pub(crate) fn probe_evidence(&mut self, cx: &mut Context<Self>) {
        if self.evidence.availability == Availability::Unknown {
            self.refresh_evidence(cx);
        }
    }

    pub(crate) fn refresh_evidence(&mut self, cx: &mut Context<Self>) {
        self.read_evidence(Read::Refresh(self.evidence.pages.max(1)), cx);
    }

    fn filter_evidence(&mut self, filters: Filters, cx: &mut Context<Self>) {
        if self.evidence.filters != filters {
            self.evidence.filters = filters;
            self.evidence.task = None;
            self.evidence.page = None;
            self.evidence.pages = 0;
            self.evidence.error = None;
            self.milestone_pages.evidence_scroll = ScrollHandle::new();
            self.refresh_evidence(cx);
        }
    }

    fn read_evidence(&mut self, read: Read, cx: &mut Context<Self>) {
        if self.evidence.availability == Availability::Unsupported || self.evidence.task.is_some() {
            return;
        }
        let Some(scope) = ProjectScope::selected(self) else {
            return;
        };
        let filters = self.evidence.filters;
        self.evidence.task = Some(scope.spawn(
            move |client, project| read.fetch(&client, &project, filters),
            |this, result, cx| this.finish_evidence(result, cx),
            cx,
        ));
        cx.notify();
    }

    fn finish_evidence(
        &mut self,
        result: Result<(Read, Option<ProjectEvidence>), Error>,
        cx: &mut Context<Self>,
    ) {
        self.evidence.task = None;
        match result {
            Ok((read, Some(page))) => self.evidence.apply_page(read, page),
            Ok((_, None)) => {
                self.evidence.reset(cx);
                self.evidence.availability = Availability::Unsupported;
                if self.tab == Tab::Evidence {
                    self.tab = Tab::Overview;
                }
            }
            Err(error) => self.evidence.fail(error, cx),
        }
        cx.notify();
    }
}

impl Read {
    fn fetch(
        self,
        client: &Client,
        project: &str,
        filters: Filters,
    ) -> Result<(Self, Option<ProjectEvidence>), Error> {
        let mut query = ProjectEvidenceQuery::default();
        query.group_by = filters.group_by;
        query.state = filters.state;
        let pages = match &self {
            Self::Refresh(pages) => *pages,
            Self::More(cursor) => {
                query.page.cursor = Some(cursor.clone());
                1
            }
        };
        let page = read_pages(client, project, query, pages)?;
        Ok((self, page))
    }
}

fn read_pages(
    client: &Client,
    project: &str,
    mut query: ProjectEvidenceQuery,
    pages: usize,
) -> Result<Option<ProjectEvidence>, Error> {
    let Some(mut page) = client.project_evidence(project, &query)? else {
        return Ok(None);
    };
    let mut seen = HashSet::new();
    for _ in 1..pages {
        let Some(cursor) = page.next_cursor.take() else {
            break;
        };
        if !seen.insert(cursor.clone()) {
            return Err(Error::InvalidResponse);
        }
        query.page.cursor = Some(cursor);
        let Some(next) = client.project_evidence(project, &query)? else {
            return Ok(None);
        };
        append(&mut page.items, next.items);
        page.next_cursor = next.next_cursor;
    }
    Ok(Some(page))
}

fn append(
    items: &mut Vec<subspace_api_client::project_evidence::ProjectEvidenceIssue>,
    next: Vec<subspace_api_client::project_evidence::ProjectEvidenceIssue>,
) {
    let known: HashSet<_> = items.iter().map(|row| row.id.as_str()).collect();
    let added: Vec<_> = next
        .into_iter()
        .filter(|row| !known.contains(row.id.as_str()))
        .collect();
    items.extend(added);
}
