use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{ListOffset, TestAppContext, px};

use super::virtualization::{mount, record};

#[gpui_kit::test]
fn filtering_away_from_the_tail_keeps_the_anchor_near_its_old_position(cx: &mut TestAppContext) {
    let records = (1..=200)
        .map(|seq| {
            let mut record = record(seq);
            record.target = if seq > 100 && seq <= 150 {
                "kept"
            } else {
                "dropped"
            }
            .into();
            record
        })
        .collect();
    let (view, cx) = mount(cx, records);
    view.update(cx, |view, cx| {
        view.list.scroll_to(ListOffset {
            item_ix: 100,
            offset_in_item: px(7.),
        });
        cx.notify();
    });
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find(("log-message", 101_u64)).visible());
    });
    view.update(cx, |view, cx| {
        view.set_target("kept");
        cx.notify();
    });
    cx.update(|window, cx| {
        window.render_frame(cx);
        // The removed anchor is followed by the next record the filter keeps,
        // rather than the list jumping to its tail.
        assert!(window.find(("log-message", 101_u64)).visible());
        assert!(window.try_find(("log-message", 150_u64)).is_none());
        assert!(window.try_find(("log-message", 100_u64)).is_none());
        assert!(window.try_find(("log-message", 1_u64)).is_none());
    });
}

#[gpui_kit::test]
fn filtering_keeps_the_surviving_record_at_the_same_scroll_offset(cx: &mut TestAppContext) {
    let records = (1..=100)
        .map(|seq| {
            let mut record = record(seq);
            record.target = if seq < 25 { "removed" } else { "retained" }.into();
            record
        })
        .collect();
    let (view, cx) = mount(cx, records);
    view.update(cx, |view, cx| {
        view.list.scroll_to(ListOffset {
            item_ix: 50,
            offset_in_item: px(7.),
        });
        cx.notify();
    });
    let before = cx.update(|window, cx| {
        window.render_frame(cx);
        window.find(("log-message", 50_u64)).bounds()
    });
    view.update(cx, |view, cx| {
        view.set_target("retained");
        cx.notify();
    });
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert_eq!(window.find(("log-message", 50_u64)).bounds(), before);
        assert!(window.try_find(("log-message", 1_u64)).is_none());
    });
}
