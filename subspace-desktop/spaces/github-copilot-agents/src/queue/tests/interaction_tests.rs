use gpui_kit::TestAppContext;

use super::{
    DIALOG_ID, QUEUE_NAV_ID, QUEUE_PAGE_ID, REMOVE_ID, SEND_ID, click, drawn, item_id, mount,
    queued, settle, task,
};
use crate::CopilotAgents;
use crate::filters::Filters;
use crate::model::{Kind, StateGroup};
use subspace_framework::dashboard::Dashboard;

#[gpui_kit::test]
fn queue_navigation_and_actions_remain_available_with_both_docks_closed(cx: &mut TestAppContext) {
    let fixture = queued(&[("example/one", "Risk A")]);
    let (space, cx) = mount(cx, fixture.dir.path(), None);
    space.update(cx, |space, cx| {
        space.navigator_open = false;
        space.select_queued(&fixture.ids[0], true, cx);
        space.show_queue(true, cx);
        space.inspector_open = false;
    });
    settle(cx);
    assert!(drawn(cx, "github-copilot-agents-queue-back-to-list"));
    assert!(
        drawn(cx, REMOVE_ID),
        "toolbar actions replace the hidden footer"
    );
    assert!(drawn(cx, SEND_ID));
    click(cx, "github-copilot-agents-queue-back-to-list");
    assert!(!drawn(cx, QUEUE_PAGE_ID));
    assert!(drawn(cx, "github-copilot-agents-open-queue"));
    click(cx, "github-copilot-agents-open-queue");
    assert!(drawn(cx, QUEUE_PAGE_ID));
}

#[gpui_kit::test]
fn confirmation_escape_uses_its_modal_context_and_respects_pending_send(cx: &mut TestAppContext) {
    let fixture = queued(&[("example/one", "Risk A")]);
    let (space, cx) = mount(cx, fixture.dir.path(), None);
    cx.update(|_, cx| <CopilotAgents as Dashboard>::bind_keys(cx));
    click(cx, QUEUE_NAV_ID);
    click(cx, item_id(&fixture.ids[0]));
    click(cx, SEND_ID);
    assert!(drawn(cx, DIALOG_ID));
    space.read_with(cx, |space, _| {
        assert!(
            space
                .queue
                .confirm
                .as_ref()
                .is_some_and(|confirm| confirm.combined.prompt.contains("# Risk A\n\nFix Risk A.")),
            "the confirmation retains the exact Markdown source"
        );
    });
    cx.simulate_keystrokes("escape");
    settle(cx);
    assert!(!drawn(cx, DIALOG_ID), "Escape cancels the confirmation");

    click(cx, SEND_ID);
    space.update(cx, |space, cx| {
        if let Some(confirm) = space.queue.confirm.as_mut() {
            confirm.sending = true;
        }
        cx.notify();
    });
    cx.simulate_keystrokes("escape");
    settle(cx);
    assert!(drawn(cx, DIALOG_ID), "Escape cannot cancel a pending send");
}

#[gpui_kit::test]
fn list_shortcuts_do_not_act_while_the_queue_is_showing(cx: &mut TestAppContext) {
    let fixture = queued(&[]);
    let (space, cx) = mount(cx, fixture.dir.path(), None);
    space.update(cx, |space, cx| {
        space.filters.kind = Some(Kind::Local);
        space.show_queue(true, cx);
    });
    cx.simulate_keystrokes("0");
    settle(cx);
    space.read_with(cx, |space, _| {
        assert_eq!(
            space.filters.kind,
            Some(Kind::Local),
            "the list's Clear filters shortcut is inactive in Queue"
        );
    });
}

#[gpui_kit::test]
fn revealing_a_sent_cloud_task_clears_filters_that_hide_it(cx: &mut TestAppContext) {
    let fixture = queued(&[]);
    let (space, cx) = mount(cx, fixture.dir.path(), None);
    space.update(cx, |space, cx| {
        space.filters = Filters {
            kind: Some(Kind::Local),
            group: Some(StateGroup::Finished),
            repo: Some("example/other".into()),
        };
        space.tasks.push(task("sent", "example/one"));
        space.rebuild(cx);
        assert!(space.rows.is_empty());
        space.reveal_sent_task(cx);
        assert_eq!(space.filters.kind, Some(Kind::Cloud));
        assert_eq!(space.filters.group, None);
        assert_eq!(space.filters.repo, None);
        let mut visible: Vec<_> = space.rows.iter().map(|row| row.key.as_str()).collect();
        visible.sort_unstable();
        assert_eq!(visible, ["cloud:sent", "cloud:task"]);
    });
}
