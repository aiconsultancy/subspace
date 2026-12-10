use super::*;

#[gpui_kit::test]
fn officers_share_a_status_under_the_message_in_both_views(cx: &mut TestAppContext) {
    cx.update(|cx| cx.set_reduce_motion(true));
    let (board, hub, cx) = ship(cx);
    let mut root = asked();
    root.text = "@aurora-lark @nova please check the release together.".into();
    let mut live = progress("tool", 7);
    live.time = near_expiry();
    let mut done = progress("completed", 8);
    done.from = Some("nova".into());
    done.account = Some("nova".into());
    inject(
        &hub,
        vec![
            Event::Line(root),
            Event::Line(live),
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
            Some("aurora-lark: Using a tool. nova: Done · 1 reply. Opens the thread")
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
            Some("aurora-lark: Using a tool. nova: Done")
        );
    });

    assert_status_ages(cx);

    let mut fresh = progress("model", 10);
    fresh.time = near_expiry();
    inject(&hub, vec![Event::Line(fresh)], cx);
    settle(cx);
    cx.update(|window, _| {
        let thread = window.within("irc-thread");
        assert_eq!(
            thread.find("irc-status:ask1").label(),
            Some("aurora-lark: Thinking. nova: Done")
        );
    });
    assert_status_ages(cx);
}

fn near_expiry() -> chrono::DateTime<chrono::Utc> {
    // A 15-second remainder exercises the real timer without running five
    // minutes of the test window's unrelated periodic work.
    chrono::Utc::now() - chrono::TimeDelta::seconds(285)
}

fn assert_status_ages(cx: &mut VisualTestContext) {
    // A timer, rather than another chat event, invalidates both views.
    cx.executor()
        .advance_clock(std::time::Duration::from_secs(16));
    cx.run_until_parked();
    cx.update(|window, cx| {
        window.draw(cx).clear(cx);
        let transcript = window.within("irc-transcript-viewport");
        assert_eq!(
            transcript.find("irc-status:ask1").label(),
            Some("aurora-lark: Stale. nova: Done · 1 reply. Opens the thread")
        );
        let thread = window.within("irc-thread");
        assert_eq!(
            thread.find("irc-status:ask1").label(),
            Some("aurora-lark: Stale. nova: Done")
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

    let mut other_client = reply("subspace", "from another device", "ask1", 77);
    other_client.own = true;
    inject(&hub, vec![Event::Line(other_client)], cx);
    settle(cx);
    assert_eq!(scroll.offset().y, gpui_kit::Pixels::ZERO);

    let mut echo = reply("subspace", "latest", "ask1", 78);
    echo.own = true;
    echo.sent_here = true;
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
