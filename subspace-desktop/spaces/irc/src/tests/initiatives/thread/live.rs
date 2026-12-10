//! A request addressed mid-message, with progress and the answer in its thread.

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{TestAppContext, VisualTestContext};
use subspace_client_irc::Event;

use super::{asked, finished, inject, progress, reply, settle, ship};
use crate::thread::MESSAGE_TAGS;

#[gpui_kit::test]
fn inline_request_progress_and_final_answer_refresh_both_views(cx: &mut TestAppContext) {
    let (_, hub, cx) = ship(cx);
    let mut request = asked();
    request.text = "Thanks, @aurora-lark. Could you check the baseline?".into();
    inject(
        &hub,
        vec![Event::Line(request), Event::Line(progress("tool", 5))],
        cx,
    );
    settle(cx);
    cx.update(|window, cx| {
        assert_eq!(
            window.find("irc-status:ask1").label(),
            Some("aurora-lark: Using a tool. Opens the thread")
        );
        window.click("irc-status:ask1", cx);
    });
    settle(cx);
    inject(
        &hub,
        vec![Event::Line(reply("aurora-lark", "result", "ask1", 7))],
        cx,
    );
    assert_answer(cx, "Using a tool");
    inject(&hub, vec![Event::Line(progress("completed", 8))], cx);
    assert_answer(cx, "Done in");
}

fn assert_answer(cx: &mut VisualTestContext, stage: &str) {
    cx.update(|window, cx| window.draw(cx).clear(cx));
    cx.update(|window, _| {
        let status = window.find("irc-status:ask1");
        let label = status.label().unwrap_or_default();
        assert!(
            label.contains(stage) && label.contains("1 reply"),
            "{label}"
        );
        assert!(window.find("inspector-section:Replies · 1").visible());
        let replies = window.within("irc-thread-replies");
        assert!(
            replies
                .try_find_by_label("aurora-lark: Reply result.")
                .is_some()
        );
    });
}

#[gpui_kit::test]
fn activity_above_reply_follows_the_thread_s_requests(cx: &mut TestAppContext) {
    let (_, hub, cx) = finished(cx, &[MESSAGE_TAGS]);
    cx.update(|window, cx| window.click("irc-status:ask1", cx));
    settle(cx);
    let mut follow_up = reply("mira", "ask2", "ask1", 49);
    follow_up.text = "Thanks, @aurora-lark. Could you check the baseline?".into();
    let mut tool = progress("tool", 50);
    tool.reply_to = Some("ask2".into());
    let mut separate = asked();
    separate.id = Some("ask3".into());
    separate.time = tool.time + chrono::TimeDelta::minutes(1);
    let mut thinking = progress("model", 52);
    thinking.reply_to = Some("ask3".into());
    inject(
        &hub,
        vec![follow_up, tool, separate, thinking]
            .into_iter()
            .map(Event::Line)
            .collect(),
        cx,
    );
    settle(cx);
    let before = cx.update(|window, _| {
        assert!(
            window
                .find("irc-activity")
                .label()
                .is_some_and(|label| label.ends_with("is thinking…"))
        );
        let activity = window.find("irc-thread-activity");
        assert!(
            activity
                .label()
                .is_some_and(|label| label.ends_with("is using a tool…"))
        );
        let editor = window.find("irc-reply-destination").bounds();
        assert!(activity.bounds().bottom() <= editor.top());
        editor
    });
    let mut completed = progress("completed", 53);
    completed.reply_to = Some("ask2".into());
    inject(&hub, vec![Event::Line(completed)], cx);
    settle(cx);
    cx.update(|window, _| {
        assert_eq!(window.find("irc-thread-activity").label(), None);
        assert_eq!(window.find("irc-reply-destination").bounds(), before);
    });
}
