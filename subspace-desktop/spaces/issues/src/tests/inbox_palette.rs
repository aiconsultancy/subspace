//! The palette while the Inbox shows: its own commands, none of the issue
//! list's, each acting on the selected notification.

use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use subspace_api_client::model::NotificationFrom;
use subspace_framework::dashboard::{CommandRun, PaletteCommand};

use super::inbox::{fixture, opened, posted};
use super::offline::{board_with_hub, settle_board};
use super::{press, render};
use crate::Issues;

fn commands(board: &Entity<Issues>, cx: &mut VisualTestContext) -> Vec<PaletteCommand> {
    cx.update(|_, cx| board.read(cx).palette_commands())
}

fn labels(board: &Entity<Issues>, cx: &mut VisualTestContext) -> Vec<String> {
    let commands = commands(board, cx);
    commands.iter().map(|c| c.label.to_string()).collect()
}

/// What the command named `label` runs.
fn command(board: &Entity<Issues>, cx: &mut VisualTestContext, label: &str) -> CommandRun {
    let found = commands(board, cx).into_iter().find(|c| c.label == label);
    found.map_or_else(|| panic!("no command named {label}"), |c| c.run)
}

/// Runs the command named `label`, as choosing it in the palette does.
fn run(board: &Entity<Issues>, cx: &mut VisualTestContext, label: &str) {
    let CommandRun::Callback(run) = command(board, cx, label) else {
        panic!("{label} is not a callback");
    };
    cx.update(|window, cx| run(window, cx));
    render(cx);
}

/// Picks `option` from the command named `label`'s list.
fn pick(board: &Entity<Issues>, cx: &mut VisualTestContext, label: &str, option: &str) {
    let CommandRun::Sub(sub) = command(board, cx, label) else {
        panic!("{label} is not a list");
    };
    cx.update(|window, cx| (sub.on_pick)(&option.to_owned().into(), window, cx));
    render(cx);
}

#[gpui_kit::test]
fn the_inbox_palette_offers_its_own_commands_and_none_of_the_lists(cx: &mut TestAppContext) {
    let offline = fixture();
    let (board, cx) = board_with_hub(&offline, cx);
    settle_board(&board, cx, |board| {
        board.inbox.counts.is_some() && board.issue("issue:1").is_some()
    });
    render(cx);
    // The list keeps a selected issue behind the Inbox.
    board.update(cx, |board, _| {
        board.list.select(crate::lines::issue_key("1"))
    });
    let list = labels(&board, cx);
    let sub_issues = cx.update(|_, cx| board.read(cx).sub_issues.action().to_owned());
    let list_only = [
        "Search issues",
        "Switch project…",
        "Filter assignee…",
        "Filter priority…",
        "Issue filters…",
        sub_issues.as_str(),
        "Open issue",
        "Copy title",
        "Copy id",
    ];
    for label in list_only.iter().chain(&["Inbox"]) {
        assert!(list.iter().any(|l| l == label), "the list offers {label}");
    }

    press(cx, "i");
    settle_board(&board, cx, |board| board.inbox.rows.items().len() == 3);
    // `j` selects the first row and reads it.
    press(cx, "j");
    let inbox = labels(&board, cx);
    for label in list_only.iter().chain(&["Inbox"]) {
        assert!(!inbox.iter().any(|l| l == label), "the Inbox hides {label}");
    }
    for label in [
        "My issues",
        "Mark selected unread",
        "Add to selection",
        "Show unread or all…",
        "Filter sender…",
        "Filter types…",
        "Turn on Important only",
        "Mark 3 read",
    ] {
        assert!(inbox.iter().any(|l| l == label), "the Inbox offers {label}");
    }
}

#[gpui_kit::test]
fn an_inbox_command_acts_on_the_selected_notification(cx: &mut TestAppContext) {
    let offline = fixture();
    let (board, cx) = opened(&offline, cx);
    press(cx, "j");
    press(cx, "j");
    settle_board(&board, cx, |_| posted(&offline, "n-2/read") == 1);
    cx.update(|_, cx| assert_eq!(board.read(cx).chosen_inbox_ids(), ["n-2"]));

    run(&board, cx, "Mark selected unread");
    settle_board(&board, cx, |_| posted(&offline, "n-2/unread") == 1);
    assert_eq!(posted(&offline, "n-1/unread"), 0, "the other row is left");

    pick(&board, cx, "Filter sender…", "People");
    cx.update(|_, cx| {
        let filter = &board.read(cx).inbox.filter;
        assert_eq!(filter.from, Some(NotificationFrom::People));
    });
}
