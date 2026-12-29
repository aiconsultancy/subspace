use std::time::Duration;

use super::*;

#[gpui_kit::test]
fn holding_the_drag_at_the_top_copies_rows_after_the_anchor_unmounts(cx: &mut TestAppContext) {
    let room = channel("#subspace");
    let mut rows: Vec<_> = (0..100)
        .map(|index| format!("row {index:03} unique trailing words"))
        .collect();
    // Literal Markdown expands the ampersands beyond the native view's
    // synchronous parse limit. The row still copies after it scrolls out.
    rows[45].push_str(&"&".repeat(900));
    let messages: Vec<_> = rows
        .iter()
        .map(|text| (LineKind::Privmsg, text.as_str()))
        .collect();
    let (hub, cx) = shown(cx, &room, turns(&room, 1, &messages), Vec::new());
    let ids = row_ids(&hub, &room, cx);
    let anchor = bounds(&ids[99], cx);
    let viewport = bounds("irc-transcript-viewport", cx);
    let start = point(anchor.left() + px(190.), anchor.bottom() - px(8.));
    let edge = point(start.x, viewport.top() - px(28.));

    cx.simulate_mouse_down(start, MouseButton::Left, Modifiers::default());
    cx.simulate_mouse_move(edge, Some(MouseButton::Left), Modifiers::default());
    for _ in 0..200 {
        // Advancing the clock runs the auto-scroll timer and scheduled redraws.
        cx.executor().advance_clock(Duration::from_millis(32));
        cx.run_until_parked();
        if cx.update(|window, _| {
            window
                .try_find(ids[0].clone())
                .is_some_and(|row| row.visible())
        }) {
            break;
        }
    }
    cx.update(|window, _| {
        assert!(
            window.try_find(ids[99].clone()).is_none(),
            "the drag must scroll past the virtualised anchor"
        );
        assert!(window.find(ids[0].clone()).visible());
    });
    cx.simulate_mouse_up(edge, MouseButton::Left, Modifiers::default());
    let selected = cx.update(TextSelection::selected_text);
    cx.update(|window, cx| window.dispatch_action(Box::new(gpui_kit::base::input::Copy), cx));
    assert_eq!(
        cx.update(|_, cx| cx.read_from_clipboard().and_then(|item| item.text())),
        Some(selected.trim().to_owned())
    );
    let copied: Vec<_> = selected.lines().filter(|line| !line.is_empty()).collect();
    assert_eq!(copied.len(), rows.len(), "{selected:?}");
    assert_eq!(&copied[..99], &rows[..99]);
    assert!(copied[99].starts_with("row 099 unique"), "{selected:?}");
    assert!(rows[99].starts_with(copied[99]));
    assert!(copied[99].len() < rows[99].len());
}
