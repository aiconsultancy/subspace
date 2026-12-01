use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{ListOffset, TestAppContext, px, size};
use subspace_core::log::{Level, Record};

use super::virtualization::{mount, record};

#[gpui_kit::test]
fn equal_count_filters_replace_rows_and_copy_all_matches(cx: &mut TestAppContext) {
    let records = (1..=200)
        .map(|seq| {
            let mut record = record(seq);
            record.target = if seq % 2 == 0 { "beta" } else { "alpha" }.into();
            record
        })
        .collect();
    let (view, cx) = mount(cx, records);
    cx.simulate_resize(size(px(2400.), px(600.)));
    super::toolbar::settle(cx);
    cx.update(|window, cx| {
        window.click("log-search", cx);
        window.input("alpha", cx);
    });
    cx.run_until_parked();
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find(("log-message", 1_u64)).visible());
        assert!(window.try_find(("log-message", 199_u64)).is_none());
        window.click("log-copy", cx);
        let copied = cx.read_from_clipboard().unwrap().text().unwrap();
        assert_eq!(copied.lines().count(), 100);
        assert!(copied.contains("Synthetic offline record 199"));
        assert!(!copied.contains("beta"));
        window.click("log-search", cx);
        for _ in 0..5 {
            window.press("backspace", cx);
        }
        window.input("beta", cx);
    });
    cx.run_until_parked();
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find(("log-message", 2_u64)).visible());
        assert!(window.try_find(("log-message", 1_u64)).is_none());
    });
    view.update(cx, |view, cx| {
        view.set_target("alpha");
        cx.notify();
    });
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.try_find(("log-message", 2_u64)).is_none());
        window.click("log-copy", cx);
        assert_eq!(
            cx.read_from_clipboard().unwrap().text().unwrap_or_default(),
            ""
        );
    });
}

fn tail_records() -> Vec<Record> {
    (1..=200)
        .map(|seq| {
            let mut record = record(seq);
            record.target = if seq <= 50 { "alpha" } else { "beta" }.into();
            record
        })
        .collect()
}

#[gpui_kit::test]
fn filtering_at_the_tail_keeps_the_newest_match_in_view(cx: &mut TestAppContext) {
    let (view, cx) = mount(cx, tail_records());
    view.update(cx, |view, cx| {
        view.scroll_to_end();
        // No frame since reaching the tail: GPUI's logical scroll top is its
        // end sentinel, one past the count row and the last match.
        assert_eq!(
            view.list.logical_scroll_top().item_ix,
            view.matching.len() + 1
        );
        view.set_target("alpha");
        cx.notify();
    });
    view.read_with(cx, |view, _| {
        assert_eq!(view.matching.len(), 50);
    });
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find(("log-message", 50_u64)).visible());
        assert!(window.find(("log-message", 45_u64)).visible());
        assert!(window.try_find(("log-message", 1_u64)).is_none());
    });
}

#[gpui_kit::test]
fn filtering_while_following_keeps_the_filtered_tail_in_view(cx: &mut TestAppContext) {
    let (view, cx) = mount(cx, tail_records());
    view.update(cx, |view, cx| {
        view.follow = true;
        view.scroll_to_end();
        cx.notify();
    });
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find(("log-message", 200_u64)).visible());
    });
    view.update(cx, |view, cx| {
        view.set_target("alpha");
        cx.notify();
    });
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find(("log-message", 50_u64)).visible());
        assert!(window.find(("log-message", 45_u64)).visible());
        assert!(window.try_find(("log-message", 1_u64)).is_none());
    });
}

#[gpui_kit::test]
fn filtering_away_from_the_tail_does_not_follow_the_end(cx: &mut TestAppContext) {
    let records = (1..=200)
        .map(|seq| {
            let mut record = record(seq);
            record.target = if seq <= 100 { "first" } else { "second" }.into();
            record
        })
        .collect();
    let (view, cx) = mount(cx, records);
    view.update(cx, |view, cx| {
        view.follow = true;
        view.list.scroll_to(ListOffset {
            item_ix: 50,
            offset_in_item: px(0.),
        });
        cx.notify();
    });
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find(("log-message", 50_u64)).visible());
    });
    view.update(cx, |view, cx| {
        view.set_target("first");
        cx.notify();
    });
    cx.update(|window, cx| {
        window.render_frame(cx);
        // Follow is on, but the viewport is away from the tail, so the
        // filter keeps the anchor rather than jumping to the newest match.
        assert!(window.find(("log-message", 50_u64)).visible());
        assert!(window.try_find(("log-message", 100_u64)).is_none());
    });
}

#[gpui_kit::test]
fn filtering_keeps_a_partly_visible_tall_last_row_in_place(cx: &mut TestAppContext) {
    let mut records: Vec<Record> = (1..=20).map(record).collect();
    records.last_mut().unwrap().fields = vec![(
        "details".into(),
        "Synthetic tall tail field with wrapped words. ".repeat(80),
    )];
    let (view, cx) = mount(cx, records);
    view.update(cx, |view, cx| {
        view.list.scroll_to(ListOffset {
            item_ix: 20,
            offset_in_item: px(0.),
        });
        cx.notify();
    });
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find(("log-message", 20_u64)).visible());
        assert!(
            window.find(("log-fields", 20_u64)).bounds().bottom()
                > window.find("log-lines").bounds().bottom(),
            "the tall last row must run past the viewport"
        );
    });
    view.update(cx, |view, cx| {
        view.set_target("virtual-log-fixture");
        cx.notify();
    });
    cx.update(|window, cx| {
        window.render_frame(cx);
        // The tall row's bottom is below the viewport, so it is not the
        // tail; the filter keeps it at the top instead of scrolling to its
        // bottom.
        assert!(window.find(("log-message", 20_u64)).visible());
    });
}

#[gpui_kit::test]
fn level_and_target_changes_refresh_matching_identities(cx: &mut TestAppContext) {
    let mut warning = record(2);
    warning.level = Level::Warn;
    warning.target = "other".into();
    let (view, cx) = mount(cx, vec![record(1), warning]);
    view.update(cx, |view, cx| view.set_level(Level::Warn, cx));
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find(("log-message", 2_u64)).visible());
        assert!(window.try_find(("log-message", 1_u64)).is_none());
    });
    view.update(cx, |view, cx| {
        view.set_level(Level::Info, cx);
        view.set_target("virtual-log-fixture");
    });
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find(("log-message", 1_u64)).visible());
        assert!(window.try_find(("log-message", 2_u64)).is_none());
    });
    view.update(cx, |view, cx| {
        view.set_target("other");
        cx.notify();
    });
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find(("log-message", 2_u64)).visible());
        assert!(window.try_find(("log-message", 1_u64)).is_none());
    });
}
