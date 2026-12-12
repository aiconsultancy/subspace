use std::{
    future::poll_fn,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    task::{Poll, Waker},
};

use gpui_kit::{Context, TestAppContext};
use serde_json::Value;
use subspace_api_client::Error;
use subspace_framework::dashboard::icon_button::IconButtonSize;

use super::{Key, start_evidence_thumbnail};
use crate::{
    Projects, Tab,
    evidence::{
        Filters,
        tests::{group, page, row},
    },
    requests::ProjectScope,
    view::tests::{Page, narrow},
};

#[gpui_kit::test]
fn a_blocked_fetch_keeps_its_slot_across_a_filter_change(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    let (report, keys) = thumbnails(2);
    let (new_report, new_keys) = thumbnails(3);
    let fetches = Arc::new(BlockedFetches::default());

    board.update(view, |board, cx| {
        board.tab = Tab::Evidence;
        // Keep the viewport from starting its own fetches during the test.
        board.record = None;
        board.evidence.seed_for_test(report);
        start_fetch(board, &keys[0], &fetches, cx);
    });
    view.run_until_parked();
    assert_eq!(fetches.running(), 1);
    board.update(view, |board, cx| {
        board.filter_evidence(Filters::parse("none", "open").unwrap(), cx);
        board.evidence.pending = None;
        assert!(!board.evidence.thumbnails.requests.contains_key(&keys[0]));
        assert_eq!(board.evidence.thumbnails.requests.remaining(), 2);

        board.evidence.seed_for_test(new_report);
        for key in &new_keys[..3] {
            start_fetch(board, key, &fetches, cx);
        }
        let requests = &board.evidence.thumbnails.requests;
        assert!(!requests.contains_key(&new_keys[2]));
    });
    view.run_until_parked();
    assert_eq!(fetches.running(), 3);

    fetches.release();
    view.run_until_parked();
    assert_eq!(fetches.running(), 0);
    board.update(view, |board, cx| {
        let thumbnails = &board.evidence.thumbnails;
        assert!(thumbnails.get(&keys[0]).is_none());
        assert!(thumbnails.get(&new_keys[0]).is_some());
        assert_eq!(thumbnails.requests.remaining(), 3);
        start_fetch(board, &new_keys[2], &fetches, cx);
    });
    view.run_until_parked();
    assert_eq!(fetches.started.load(Ordering::SeqCst), 4);
}

#[gpui_kit::test]
fn a_filter_change_skips_queued_fetches(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    let (report, keys) = thumbnails(2);
    let fetches = Arc::new(BlockedFetches::default());
    board.update(view, |board, cx| {
        board.tab = Tab::Evidence;
        board.record = None;
        board.evidence.seed_for_test(report);
        start_fetch(board, &keys[0], &fetches, cx);
        board.filter_evidence(Filters::parse("none", "open").unwrap(), cx);
        board.evidence.pending = None;
    });
    view.run_until_parked();
    assert_eq!(fetches.started.load(Ordering::SeqCst), 0);
    board.read_with(view, |board, _| {
        assert_eq!(board.evidence.thumbnails.requests.remaining(), 3);
    });
}

fn start_fetch(
    board: &mut Projects,
    key: &Key,
    fetches: &Arc<BlockedFetches>,
    cx: &mut Context<Projects>,
) {
    let scope = ProjectScope::selected(board).unwrap();
    start_evidence_thumbnail(board, scope, key.clone(), fetches.clone().fetch(), cx);
}

struct BlockedFetches {
    started: AtomicUsize,
    running: AtomicUsize,
    waiters: Mutex<Option<Vec<Waker>>>,
}

impl Default for BlockedFetches {
    fn default() -> Self {
        Self {
            started: AtomicUsize::new(0),
            running: AtomicUsize::new(0),
            waiters: Mutex::new(Some(Vec::new())),
        }
    }
}

impl BlockedFetches {
    async fn fetch(self: Arc<Self>) -> Result<Arc<gpui_kit::RenderImage>, Error> {
        self.started.fetch_add(1, Ordering::SeqCst);
        self.running.fetch_add(1, Ordering::SeqCst);
        poll_fn(|cx| {
            let mut queue = self.waiters.lock().unwrap();
            if let Some(waiters) = queue.as_mut() {
                waiters.push(cx.waker().clone());
                Poll::Pending
            } else {
                Poll::Ready(())
            }
        })
        .await;
        self.running.fetch_sub(1, Ordering::SeqCst);
        Err(Error::Network)
    }

    fn running(&self) -> usize {
        self.running.load(Ordering::SeqCst)
    }

    fn release(&self) {
        for waiter in self.waiters.lock().unwrap().take().unwrap() {
            waiter.wake();
        }
    }
}

fn thumbnails(
    issue: usize,
) -> (
    subspace_api_client::project_evidence::ProjectEvidence,
    Vec<Key>,
) {
    let report = page(group("all", Value::Null), vec![row(issue, "all", 4)]);
    let keys = report.items[0].evidence[0]
        .screenshots()
        .map(|media| Key::from_media(&media).unwrap())
        .collect();
    (report, keys)
}
