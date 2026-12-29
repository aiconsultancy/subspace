use std::{
    future::poll_fn,
    iter,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    task::{Poll, Waker},
};

use gpui_kit::{Context, TestAppContext, px, size, test::TestWindowExt as _};
use serde_json::Value;
use subspace_api_client::Error;
use subspace_framework::dashboard::icon_button::IconButtonSize;

use super::{CACHE_ITEMS, DecodeLimits, Key, decode_thumbnail, start_evidence_thumbnail};
use crate::view::tests::narrow_no_frame;
use crate::{
    ProjectSection, Projects,
    evidence::{
        Filters,
        tests::{group, page, row},
    },
    requests::ProjectScope,
    view::tests::Page,
};

#[gpui_kit::test]
fn a_blocked_fetch_keeps_its_slot_across_a_filter_change(cx: &mut TestAppContext) {
    let (board, view) = narrow_no_frame(IconButtonSize::Small, Page::Overview, cx);
    let (report, keys) = thumbnails(2);
    let (new_report, new_keys) = thumbnails(3);
    let fetches = Arc::new(BlockedFetches::default());

    board.update(view, |board, cx| {
        board.section = ProjectSection::Evidence;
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
    let (board, view) = narrow_no_frame(IconButtonSize::Small, Page::Overview, cx);
    let (report, keys) = thumbnails(2);
    let fetches = Arc::new(BlockedFetches::default());
    board.update(view, |board, cx| {
        board.section = ProjectSection::Evidence;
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
    board.evidence.thumbnails.selected.insert(key.clone());
    start_evidence_thumbnail(board, scope, key.clone(), fetches.clone().fetch(), cx);
}

#[gpui_kit::test]
fn a_fixed_viewport_over_capacity_stops_requesting_thumbnails(cx: &mut TestAppContext) {
    let (board, view) = narrow_no_frame(IconButtonSize::Small, Page::Overview, cx);
    view.simulate_resize(size(px(1800.), px(4000.)));
    let report = page(
        group("all", Value::Null),
        (1..=10).map(|id| row(id, "all", 12)).collect(),
    );
    let keys: Vec<_> = report
        .items
        .iter()
        .flat_map(|row| row.evidence[0].screenshots())
        .map(|media| Key::from_media(&media).unwrap())
        .collect();
    let excess_key = &keys[CACHE_ITEMS];
    board.update(view, |board, cx| {
        board.section = ProjectSection::Evidence;
        board.evidence.seed_for_test(report);
        // The last selected tile must evict the excess tile, even though it
        // is the most recently cached entry.
        let thumbnails = &mut board.evidence.thumbnails;
        thumbnails.cache.extend(
            keys[..CACHE_ITEMS - 1]
                .iter()
                .chain(iter::once(excess_key))
                .map(|key| (key.clone(), None)),
        );
        cx.notify();
    });
    for _ in 0..4 {
        view.update(|window, cx| window.render_frame(cx));
        view.run_until_parked();
    }
    for _ in 0..2 {
        board.update(view, |_, cx| cx.notify());
        view.update(|window, cx| {
            window.render_frame(cx);
            let board = board.read(cx);
            let tile = window.find(format!("project-evidence-image:{}", excess_key.media));
            assert!(board.evidence.scroll.bounds().intersects(&tile.bounds()));
        });
        board.read_with(view, |board, _| {
            let thumbnails = &board.evidence.thumbnails;
            assert_eq!(thumbnails.selected.len(), CACHE_ITEMS);
            assert_eq!(thumbnails.cache.len(), CACHE_ITEMS);
            assert!(thumbnails.get(excess_key).is_none());
            assert!(
                keys[..CACHE_ITEMS]
                    .iter()
                    .all(|key| thumbnails.get(key).is_some())
            );
            assert_eq!(thumbnails.requests.keys().count(), 0);
        });
    }
}

#[gpui_kit::test]
fn a_loaded_thumbnail_keeps_its_image(cx: &mut TestAppContext) {
    let (board, view) = narrow_no_frame(IconButtonSize::Small, Page::Overview, cx);
    let (report, keys) = thumbnails(2);
    let limits = DecodeLimits {
        encoded_bytes: PIXEL.len(),
        dimension: 1,
        pixels: 1,
    };
    let image = decode_thumbnail(PIXEL, "image/gif", limits, 1).unwrap();
    board.update(view, |board, cx| {
        board.section = ProjectSection::Evidence;
        board.evidence.seed_for_test(report);
        let thumbnails = &mut board.evidence.thumbnails;
        thumbnails.cache = keys
            .into_iter()
            .map(|key| (key, Some(image.clone())))
            .collect();
        cx.notify();
    });
    let mut shown = Vec::new();
    for _ in 0..6 {
        board.update(view, |_, cx| cx.notify());
        view.update(|window, cx| window.render_frame(cx));
        view.run_until_parked();
        shown.push(board.read_with(view, |board, _| board.evidence.thumbnails.selected.len()));
    }
    // This window has room for two of the four tiles. They must still count
    // as visible once they show their images.
    assert_eq!(shown, [2; 6]);
}

/// A white GIF of one pixel.
const PIXEL: &[u8] =
    b"GIF89a\x01\0\x01\0\x80\0\0\xff\xff\xff\0\0\0,\0\0\0\0\x01\0\x01\0\0\x02\x02D\x01\0;";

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
