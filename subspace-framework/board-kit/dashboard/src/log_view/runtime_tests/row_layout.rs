use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{ListOffset, TestAppContext, px, size};

use super::virtualization::{mount, record};

#[gpui_kit::test]
fn wrapped_rows_relayout_after_width_rem_and_font_changes(cx: &mut TestAppContext) {
    let records = (1..=100)
        .map(|seq| {
            let mut record = record(seq);
            record.message = "Synthetic wrapped message with offline words. ".repeat(12);
            record.fields = vec![(
                "details".into(),
                "Synthetic structured field words. ".repeat(12),
            )];
            record
        })
        .collect();
    let (view, cx) = mount(cx, records);
    let wide = cx.update(|window, cx| {
        window.render_frame(cx);
        window.find(("log-message", 1_u64)).bounds().size.height
    });
    cx.simulate_resize(size(px(800.), px(600.)));
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find(("log-message", 1_u64)).bounds().size.height > wide);
    });
    view.update(cx, |view, cx| {
        view.list.scroll_to(ListOffset {
            item_ix: 50,
            offset_in_item: px(0.),
        });
        cx.notify();
    });
    cx.update(|window, cx| {
        window.render_frame(cx);
        window.set_rem_size(px(24.));
        let mut density = crate::density::Density::default();
        density.set("--mono-font", 18.);
        cx.set_global(density);
        cx.refresh_windows();
    });
    cx.update(|window, cx| {
        window.render_frame(cx);
        let message = window.find(("log-message", 50_u64)).bounds();
        let fields = window.find(("log-fields", 50_u64)).bounds();
        let content = window.find("log-lines").bounds();
        assert!(message.size.height > wide);
        assert!(fields.top() >= message.bottom());
        assert!(fields.right() <= content.right());
        assert!(fields.size.height > px(40.));
    });
    view.read_with(cx, |view, _| {
        let metrics = view.row_metrics.as_ref().unwrap();
        assert_eq!((metrics.rem, metrics.mono_font), (px(24.), px(18.)));
    });
}

#[gpui_kit::test]
fn following_rollover_reaches_the_bottom_of_a_tall_last_record(cx: &mut TestAppContext) {
    let (view, cx) = mount(cx, (10_001..=15_000).map(record).collect());
    super::toolbar::settle(cx);
    cx.update(|window, cx| {
        assert!(window.find(("log-message", 10_001_u64)).visible());
        window.click("log-follow", cx);
        assert!(window.find(("log-message", 15_000_u64)).visible());
    });
    view.update(cx, |view, cx| {
        let mut last = record(15_001);
        last.message = "Synthetic tall tail message with wrapped words. ".repeat(300);
        last.fields = vec![("tail".into(), "Synthetic final field".into())];
        view.append_records(vec![last]);
        cx.notify();
    });
    cx.update(|window, cx| {
        window.render_frame(cx);
        let fields = window.find(("log-fields", 15_001_u64));
        let content = window.find("log-lines").bounds();
        assert!(fields.visible());
        assert!(fields.bounds().bottom() <= content.bottom());
        // The record retains its two-pixel bottom padding and one-pixel border.
        assert!(fields.bounds().bottom() >= content.bottom() - px(4.));
        assert!(window.try_find(("log-message", 10_001_u64)).is_none());
        window.click("log-follow", cx);
    });
    view.read_with(cx, |view, _| {
        assert_eq!(view.records.len(), 5_000);
        assert_eq!(view.matching.first(), Some(&10_002));
        assert_eq!(view.matching.last(), Some(&15_001));
        assert!(!view.follow && view.poll.is_none());
    });
}
