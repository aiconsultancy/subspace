//! The selected project's evidence, with reads scoped to its account and filters.
mod filters;
mod navigation;
mod pagination;
#[cfg(test)]
mod tests;
mod thumbnails;
pub(crate) mod view;

use gpui_kit::{App, Context, ScrollHandle, Task};
use subspace_api_client::{
    Error,
    project_evidence::{
        ProjectEvidence, ProjectEvidenceGroupBy, ProjectEvidenceQuery, ProjectEvidenceState,
        ProjectEvidenceSummary,
    },
};

pub(crate) use navigation::EvidenceReturn;
use navigation::RowAnchor;
use pagination::{PageResponse, Pages, Read, ReadResult};

use crate::{ProjectSection, Projects, navigation::Shown, requests::ProjectScope};

// 10 issues × 6 entries × 60 KB of JSON-escaped notes, plus about 1.2 MB
// of screenshot descriptors, is under 5 MB.
const EVIDENCE_PAGE_SIZE: u32 = 10;

#[derive(Clone, Copy, Default, PartialEq, Eq)]
struct Filters {
    group_by: ProjectEvidenceGroupBy,
    state: ProjectEvidenceState,
}

impl Filters {
    fn query(self, cursor: Option<String>) -> ProjectEvidenceQuery {
        let mut query = ProjectEvidenceQuery::default();
        query.group_by = self.group_by;
        query.state = self.state;
        query.page.limit = EVIDENCE_PAGE_SIZE;
        query.page.cursor = cursor;
        query
    }
}

#[derive(Default)]
pub(crate) struct Evidence {
    filters: Filters,
    pages: Option<Pages>,
    error: Option<(Read, Error)>,
    availability: Availability,
    pending: Option<Pending>,
    thumbnails: thumbnails::Thumbnails,
    pub(crate) scroll: ScrollHandle,
    anchor: Option<RowAnchor>,
}

struct Pending {
    read: Read,
    _task: Task<()>,
}

#[derive(Default, PartialEq, Eq)]
enum Availability {
    #[default]
    Unknown,
    Available,
    Unsupported,
}

impl Evidence {
    pub(crate) fn reset(&mut self, cx: &mut App) {
        self.thumbnails.clear(cx);
        *self = Self {
            thumbnails: std::mem::take(&mut self.thumbnails),
            ..Self::default()
        };
    }

    #[cfg(test)]
    pub(crate) fn seed_for_test(&mut self, report: ProjectEvidence) {
        self.availability = Availability::Available;
        self.error = None;
        self.thumbnails.retain_requests(&report);
        self.pages = Some(Pages::first(report));
    }

    pub(crate) fn visible(&self) -> bool {
        self.availability == Availability::Available
    }

    fn report(&self) -> Option<&ProjectEvidence> {
        self.pages.as_ref().map(|pages| &pages.report)
    }

    fn read_more(&self) -> Option<Read> {
        Some(Read::More(self.report()?.next_cursor.clone()?))
    }

    fn set_filters(&mut self, filters: Filters) -> bool {
        if self.filters == filters {
            return false;
        }
        self.filters = filters;
        self.pending = None;
        self.pages = None;
        self.error = None;
        self.scroll = ScrollHandle::new();
        self.anchor = None;
        self.thumbnails.retire_requests();
        true
    }

    fn apply_page(&mut self, pages: Pages) {
        self.availability = Availability::Available;
        if let Some(current) = &mut self.pages
            && current.report == pages.report
        {
            current.cursors = pages.cursors;
        } else {
            self.thumbnails.retain_requests(&pages.report);
            self.pages = Some(pages);
        }
        self.error = None;
        self.thumbnails.retry_failures();
    }

    fn fail(&mut self, read: Read, error: Error, cx: &mut App) {
        self.availability = Availability::Available;
        let lost_access = matches!(
            error,
            Error::Forbidden | Error::NotFound | Error::SignInNeeded | Error::DeviceRevoked
        );
        let read = if lost_access {
            self.pages = None;
            self.anchor = None;
            self.thumbnails.clear(cx);
            Read::First
        } else {
            read
        };
        self.error = Some((read, error));
    }
}

// qual:allow(coupling, oi) reason: "The Projects lifecycle coordinates retained evidence with the selected project, filtering and navigation."
impl Projects {
    /// Whether the pane shows project evidence, with nothing open over it.
    fn shows_evidence(&self) -> bool {
        matches!(self.shown(), Shown::Section(ProjectSection::Evidence))
    }

    pub(crate) fn evidence_summary(&self) -> Option<&ProjectEvidenceSummary> {
        if !self.shows_evidence() {
            return None;
        }
        self.visible_record()?;
        self.evidence.report().map(|page| &page.summary)
    }

    pub(crate) fn probe_evidence(&mut self, cx: &mut Context<Self>) {
        if self.evidence.availability == Availability::Unknown {
            self.refresh_evidence(cx);
        }
    }

    pub(crate) fn refresh_evidence(&mut self, cx: &mut Context<Self>) {
        let pages = self.evidence.pages.as_ref().map_or(1, Pages::page_count);
        self.read_evidence(Read::Refresh(pages), cx);
    }

    pub(crate) fn reprobe_evidence(&mut self, cx: &mut Context<Self>) {
        if self.evidence.availability == Availability::Unsupported && !self.editing_held() {
            self.read_evidence(Read::Reprobe, cx);
        }
    }

    fn filter_evidence(&mut self, filters: Filters, cx: &mut Context<Self>) {
        if self.evidence.set_filters(filters) {
            self.refresh_evidence(cx);
        }
    }

    fn read_evidence(&mut self, read: Read, cx: &mut Context<Self>) {
        if self.evidence.pending.is_some()
            || (self.evidence.availability == Availability::Unsupported && read != Read::Reprobe)
        {
            return;
        }
        let Some(scope) = ProjectScope::selected(self) else {
            return;
        };
        let filters = self.evidence.filters;
        let executor = cx.background_executor().clone();
        let target = scope.clone();
        self.spawn_evidence_read(
            read,
            scope,
            move |cursor| {
                let scope = target.clone();
                executor.spawn(async move {
                    scope.run_scoped(|client, project| {
                        client.project_evidence(&project, &filters.query(cursor))
                    })
                })
            },
            cx,
        );
    }

    fn spawn_evidence_read<F: Future<Output = PageResponse> + 'static>(
        &mut self,
        read: Read,
        scope: ProjectScope,
        fetch: impl FnMut(Option<String>) -> F + 'static,
        cx: &mut Context<Self>,
    ) {
        let restoring_row = self.evidence.restoring_row();
        let request = read.clone();
        let task = cx.spawn(async move |board, cx| {
            let result = request.read_with(restoring_row, fetch).await;
            _ = board.update(cx, |board, cx| {
                if scope.current(board) {
                    board.finish_evidence(result, cx);
                }
            });
        });
        self.evidence.pending = Some(Pending { read, _task: task });
        cx.notify();
    }

    fn finish_evidence(&mut self, result: Result<ReadResult, Error>, cx: &mut Context<Self>) {
        let Some(Pending { read, .. }) = self.evidence.pending.take() else {
            return;
        };
        let result = match (&read, result) {
            (Read::More(cursor), Ok(ReadResult::Loaded(pages))) => {
                let Some(previous) = &self.evidence.pages else {
                    return;
                };
                previous
                    .append(cursor.clone(), pages.report)
                    .map(|pages| pages.map_or(ReadResult::Restart, ReadResult::Loaded))
            }
            (_, result) => result,
        };
        match result {
            Ok(ReadResult::Loaded(pages)) => self.evidence.apply_page(pages),
            Ok(ReadResult::Restart) if self.evidence.take_restart() => {
                self.read_evidence(Read::First, cx);
                return;
            }
            Ok(ReadResult::Restart) => self.evidence.fail(Read::First, Error::InvalidResponse, cx),
            Ok(ReadResult::Unsupported) => {
                self.evidence.reset(cx);
                self.evidence.availability = Availability::Unsupported;
                if self.section == ProjectSection::Evidence {
                    self.section = ProjectSection::Overview;
                }
            }
            Err(error) if read == Read::Reprobe && error.is_unreachable() => {}
            Err(error) => self.evidence.fail(read, error, cx),
        }
        self.continue_to_evidence_anchor(cx);
        cx.notify();
    }
}
