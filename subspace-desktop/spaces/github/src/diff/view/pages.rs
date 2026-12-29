//! Loading and validating pinned file continuations.

use std::time::{Duration, Instant};

use gpui_kit::{App, Context, Task};
use subspace_client_fleet::{
    Error, FleetClient,
    diff::{DiffFilePage, DiffRead, DiffTarget, V1DiffFilePage},
};
use subspace_framework::dashboard::Toast;

use super::super::model::{FileView, append_patch};
use super::read_executor::ReadExecutor;
use super::{DiffEvent, DiffSource, DiffView};

pub(super) type PageResult = Result<V1DiffFilePage, Error>;

impl DiffView {
    pub(super) fn load_more(&mut self, index: usize, cx: &mut Context<Self>) {
        let (DiffSource::Fleet(source), Some(page), Some(at)) = (
            self.source.clone(),
            self.patch_cursor(index, cx).map(str::to_owned),
            self.fleet.fingerprint.clone(),
        ) else {
            return;
        };
        let client = match source.client(cx) {
            Ok(client) => client,
            Err(help) => {
                cx.emit(DiffEvent::Toast(Toast::error(help)));
                return;
            }
        };
        self.fleet.loading.insert(index);
        self.fleet.busy_pages.remove(&index);
        let mode = self.fleet.mode;
        let read = self.fleet.page_read.clone();
        let guard = read.clone();
        let pinned = at.clone();
        let path = self.files[index].file.path.clone();
        let worker = ReadExecutor::start(
            cx,
            Box::new(move || {
                let request = DiffFilePage {
                    path: &path,
                    page: Some(&page),
                    at: &at,
                    side: None,
                };
                read_patch(&client, source.request(mode), request, &read)
            }),
        );
        cx.spawn(async move |view, cx| {
            let result = worker.await;
            _ = view.update(cx, |view, cx| {
                view.finish_page(&guard, &pinned, index, result, cx);
            });
        })
        .detach();
        cx.notify();
    }

    fn patch_cursor(&self, index: usize, cx: &App) -> Option<&str> {
        if self.crew_pages_suspended()
            || self.fleet.loading.contains(&index)
            || self
                .fleet
                .busy_pages
                .get(&index)
                .is_some_and(|busy| busy.remaining(cx) > 0)
        {
            return None;
        }
        self.files.get(index)?.next_page.as_deref()
    }

    pub(super) fn finish_page(
        &mut self,
        guard: &DiffRead,
        at: &str,
        index: usize,
        result: PageResult,
        cx: &mut Context<Self>,
    ) {
        if guard.check().is_err() || self.fleet.fingerprint.as_deref() != Some(at) {
            return;
        }
        if self.check_crew_access(cx) {
            cx.notify();
            return;
        }
        self.fleet.loading.remove(&index);
        match result {
            Ok(page) => {
                self.fleet.note_unstable_page(page.unstable);
                apply_page(&mut self.files[index], page);
                self.update_partial_line(index);
                self.highlights.remove(&index);
                self.highlighting.remove(&index);
                self.rebuild();
            }
            Err(Error::Busy(wait)) => {
                self.fleet.busy_pages.insert(index, PageBusy::new(wait, cx));
            }
            Err(error) => self.fleet_page_error(error, cx),
        }
        cx.notify();
    }

    pub(super) fn invalidate_pages(&mut self) {
        self.invalidate_patch_pages();
        self.cancel_binary_read();
    }

    pub(super) fn invalidate_patch_pages(&mut self) {
        self.fleet.page_read.cancel_and_reset();
        self.fleet.loading.clear();
        self.fleet.busy_pages.clear();
    }

    pub(super) fn mark_crew_stale(&mut self) {
        self.fleet.stale_page = true;
        self.fleet.stale_revision += 1;
        self.invalidate_pages();
    }

    pub(super) fn fleet_page_error(&mut self, error: Error, cx: &mut Context<Self>) {
        match error {
            Error::DiffReadCancelled => {}
            error if self.reject_crew_access(error, cx) => {}
            Error::StaleDiff => self.mark_crew_stale(),
            Error::NotFound => cx.emit(DiffEvent::Toast(Toast::error(
                "This file is no longer available. Refresh the diff.",
            ))),
            other => cx.emit(DiffEvent::Toast(Toast::error(other.to_string()))),
        }
    }
}

fn read_patch(
    client: &FleetClient,
    target: DiffTarget<'_>,
    request: DiffFilePage<'_>,
    read: &DiffRead,
) -> PageResult {
    validate_page(read.retry(|| client.diff_file(target, request))?, &request)
}

#[derive(Clone, Copy)]
pub(super) struct BusyUntil {
    since: Instant,
    wait: u64,
}

impl BusyUntil {
    pub(super) fn new(since: Instant, seconds: u64) -> Self {
        Self {
            since,
            wait: seconds,
        }
    }

    pub(super) fn delay(self, now: Instant) -> Duration {
        Duration::from_secs(self.wait).saturating_sub(now.saturating_duration_since(self.since))
    }

    pub(super) fn remaining(self, now: Instant) -> u64 {
        let delay = self.delay(now);
        delay
            .as_secs()
            .saturating_add(u64::from(delay.subsec_nanos() != 0))
    }
}

pub(super) struct PageBusy {
    until: BusyUntil,
    _clock: Option<Task<()>>,
}

impl PageBusy {
    pub(super) fn new(wait: Option<u64>, cx: &mut Context<DiffView>) -> Self {
        let until = BusyUntil::new(cx.background_executor().now(), wait.unwrap_or_default());
        Self {
            until,
            _clock: countdown(cx, move |now| until.delay(now)),
        }
    }

    pub(super) fn remaining(&self, cx: &App) -> u64 {
        self.until.remaining(cx.background_executor().now())
    }
}

pub(super) fn countdown(
    cx: &mut Context<DiffView>,
    delay: impl Fn(Instant) -> Duration + 'static,
) -> Option<Task<()>> {
    (!delay(cx.background_executor().now()).is_zero()).then(|| {
        cx.spawn(async move |view, cx| {
            let executor = cx.background_executor().clone();
            let mut left = delay(executor.now());
            loop {
                executor.timer(left.min(Duration::from_secs(1))).await;
                if view.update(cx, |_, cx| cx.notify()).is_err() {
                    break;
                }
                left = delay(executor.now());
                if left.is_zero() {
                    break;
                }
            }
        })
    })
}

pub(super) fn busy_message(remaining: u64) -> String {
    match remaining {
        0 => "Stargate is busy.".to_owned(),
        1 => "Stargate is busy. Try again in 1 second.".to_owned(),
        seconds => {
            format!("Stargate is busy. Try again in {seconds} seconds.")
        }
    }
}

fn apply_page(file: &mut FileView, page: V1DiffFilePage) {
    if let Some(patch) = page.file.patch {
        let text = file.file.patch.get_or_insert_with(String::new);
        append_patch(&mut file.patch, text, &patch);
        text.push_str(&patch);
        if !file.binary {
            file.reason = None;
        }
    }
    file.next_page = page.file.patch_next_page;
}

pub(super) fn validate_page(
    page: V1DiffFilePage,
    request: &DiffFilePage<'_>,
) -> Result<V1DiffFilePage, Error> {
    if page.fingerprint != request.at {
        return Err(Error::StaleDiff);
    }
    if page.file.path != request.path
        || (request.page.is_some() && page.file.patch_next_page.as_deref() == request.page)
    {
        return Err(Error::InvalidResponse);
    }
    Ok(page)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{DiffFilePage, Error, V1DiffFilePage, apply_page, validate_page};
    use crate::diff::view::source::fleet_file;

    fn page(fingerprint: &str, patch: &str, next: Option<&str>) -> V1DiffFilePage {
        serde_json::from_value(json!({ "fingerprint": fingerprint, "file": {
            "path": "notes.txt", "status": "added", "additions": 1, "deletions": 0,
            "patch": patch, "patchNextPage": next,
        } }))
        .unwrap()
    }

    #[test]
    fn joins_patch_pages_before_parsing_and_rejects_a_changed_checkout() {
        let request = DiffFilePage {
            path: "notes.txt",
            page: Some("next"),
            at: "snapshot",
            side: None,
        };
        let mut file = fleet_file(page("snapshot", "@@ -0,0 +1 @@\n+exa", Some("next")).file);
        let mismatch = validate_page(page("new", "mple.com\n", None), &request);
        assert_eq!(mismatch.err(), Some(Error::StaleDiff));
        let page = validate_page(page("snapshot", "mple.com\n", None), &request).unwrap();
        apply_page(&mut file, page);
        assert_eq!(file.patch.lines[0].text, "example.com");
        assert!(file.next_page.is_none());
    }
}
