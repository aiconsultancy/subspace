use super::*;

#[gpui_kit::test]
fn officers_share_a_status_under_the_message_in_both_views(cx: &mut TestAppContext) {
    let (board, hub, cx) = ship(cx);
    let mut root = asked();
    root.text = "@aurora-lyra @nova please check the release together.".into();
    let mut done = progress("completed", 8);
    done.from = Some("nova".into());
    done.account = Some("nova".into());
    inject(
        &hub,
        vec![
            Event::Line(root),
            Event::Line(progress("tool", 7)),
            Event::Line(done),
            Event::Line(reply("nova", "answer", "ask1", 9)),
        ],
        cx,
    );
    settle(cx);
    cx.update(|window, cx| {
        let status = window.find("irc-status:ask1");
        assert_eq!(
            status.label(),
            Some("aurora-lyra: Using a tool. nova: Done · 1 reply. Opens the thread")
        );
        window.click("irc-status:ask1", cx);
    });
    settle(cx);
    board.read_with(cx, |board, _| {
        assert_eq!(board.threads.shown(&channel(SHIP)).unwrap().reply_count, 1);
    });
    cx.update(|window, _| {
        let thread = window.within("irc-thread");
        assert_eq!(
            thread.find("irc-status:ask1").label(),
            Some("aurora-lyra: Using a tool. nova: Done")
        );
    });
}

#[gpui_kit::test]
fn a_sent_reply_reveals_its_echo(cx: &mut TestAppContext) {
    let (board, hub, cx) = finished(cx, &[MESSAGE_TAGS]);
    cx.update(|window, cx| window.click("irc-status:ask1", cx));
    settle(cx);
    let earlier = (50..77)
        .map(|minute| Event::Line(reply("mira", &format!("earlier-{minute}"), "ask1", minute)));
    inject(&hub, earlier.collect(), cx);
    settle(cx);
    let scroll = board.read_with(cx, |board, _| {
        board.threads.scroll(&channel(SHIP)).unwrap().clone()
    });
    assert_eq!(scroll.offset().y, gpui_kit::Pixels::ZERO);

    let mut echo = reply("subspace", "latest", "ask1", 78);
    echo.own = true;
    inject(&hub, vec![Event::Line(echo)], cx);
    settle(cx);
    assert!(scroll.offset().y < gpui_kit::Pixels::ZERO);
    let seq = seq(&hub, "latest", cx);
    cx.update(|window, _| {
        let latest = window.find(format!("irc-thread-line:{seq}")).bounds();
        let viewport = window.find("workspace-inspector-body").bounds();
        assert!(latest.bottom() <= viewport.bottom());
        assert!(latest.top() >= viewport.top());
    });
}
