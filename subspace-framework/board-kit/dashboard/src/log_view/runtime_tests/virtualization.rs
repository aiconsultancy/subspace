use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{
    Context, Entity, ListOffset, ScrollDelta, TestAppContext, VisualTestContext, point, px, size,
};
use subspace_core::log::{Level, Record};

use super::LogView;

pub(super) fn record(seq: u64) -> Record {
    Record {
        seq,
        at: chrono::DateTime::from_timestamp(1_800_000_000, 0).unwrap(),
        level: Level::Info,
        target: "virtual-log-fixture".into(),
        message: format!("Synthetic offline record {seq}"),
        fields: vec![("operation".into(), "offline fixture".into())],
    }
}

pub(super) fn mount(
    cx: &mut TestAppContext,
    records: Vec<Record>,
) -> (Entity<LogView>, &mut VisualTestContext) {
    cx.update(gpui_kit::init);
    let (view, cx) = cx.add_window_view(LogView::new);
    cx.simulate_resize(size(px(1200.), px(600.)));
    view.update(cx, |view, cx| {
        view.poll = None;
        view.follow = false;
        view.records = records;
        view.refresh_matching();
        // The process log may have had a few records whose tail fitted the
        // viewport; start the fixture at a deterministic top.
        view.list.scroll_to(ListOffset::default());
        cx.notify();
    });
    (view, cx)
}

fn jump(view: &mut LogView, item_ix: usize, cx: &mut Context<LogView>) {
    view.list.scroll_to(ListOffset {
        item_ix,
        offset_in_item: px(0.),
    });
    cx.notify();
}

#[gpui_kit::test]
fn wheel_scrolling_up_from_the_tail_reaches_measured_rows(cx: &mut TestAppContext) {
    let (view, cx) = mount(cx, (1..=200).map(record).collect());
    cx.update(|window, cx| {
        window.render_frame(cx);
    });
    view.update(cx, |view, cx| {
        view.scroll_to_end();
        cx.notify();
    });
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find(("log-message", 200_u64)).visible());
    });
    let before = view.read_with(cx, |view, _| view.list.logical_scroll_top());
    cx.update(|window, cx| {
        window.scroll(
            "log-lines",
            ScrollDelta::Pixels(point(px(0.), px(200.))),
            cx,
        );
    });
    let after = view.read_with(cx, |view, _| view.list.logical_scroll_top());
    assert!(
        after.item_ix < before.item_ix
            || (after.item_ix == before.item_ix && after.offset_in_item < before.offset_in_item),
        "wheel up must leave the rendered tail: {before:?} -> {after:?}"
    );
    // A row just above the old top proves the wheel entered the measured
    // rows above the tail; jumping to the oldest record proves it did not.
    let earlier = before.item_ix.saturating_sub(2);
    cx.update(|window, _| {
        assert!(window.find(("log-message", earlier as u64)).visible());
        assert!(window.try_find(("log-message", 1_u64)).is_none());
    });
}

#[gpui_kit::test]
fn production_log_only_constructs_viewport_rows(cx: &mut TestAppContext) {
    let (view, cx) = mount(cx, (1..=5_000).map(record).collect());
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find(("log-message", 1_u64)).visible());
        assert!(
            window.try_find(("log-message", 2_500_u64)).is_none(),
            "offscreen record must not be constructed by the production renderer"
        );
        assert!(window.try_find(("log-message", 5_000_u64)).is_none());
    });
    view.update(cx, |view, cx| jump(view, 2_500, cx));
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find(("log-message", 2_500_u64)).visible());
        assert!(window.try_find(("log-message", 1_u64)).is_none());
        assert!(window.try_find(("log-message", 5_000_u64)).is_none());
    });
    view.update(cx, |view, cx| {
        view.scroll_to_end();
        cx.notify();
    });
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find(("log-message", 5_000_u64)).visible());
        assert!(window.try_find(("log-message", 2_500_u64)).is_none());
    });
}
