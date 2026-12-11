//! A notification row's context menu. It acts on the selection, which a
//! right-click on a row outside it first makes that row alone: Open for one
//! row, Mark read or unread, adding the row to the selection or taking it
//! away, and Follow or Unfollow for one row about an issue.

use gpui_kit::{App, Context, WeakEntity, Window};
use subspace_framework::dashboard::Activate;
use subspace_framework::dashboard::row_menu::{GroupedMenu, MenuCommand, MenuGroup};
use subspace_framework::lucide::IconName;

use crate::Issues;
use crate::inbox::keys::{ToggleCheck, ToggleRead};
use crate::inbox::{Record, Target};

/// Builds the row's menu as it opens, from the board as it is then.
pub(super) fn builder(
    id: String,
    cx: &Context<Issues>,
) -> impl Fn(&mut Window, &mut App) -> GroupedMenu + 'static {
    let weak = cx.weak_entity();
    move |_, cx| {
        weak.read_with(cx, |issues, _| commands(issues, &id, &weak))
            .unwrap_or_default()
    }
}

fn commands(issues: &Issues, id: &str, weak: &WeakEntity<Issues>) -> GroupedMenu {
    let chosen = issues.chosen_inbox_ids();
    let mut menu = GroupedMenu::new()
        .with(mark(issues, &chosen, weak))
        .with(selection(issues, id, weak));
    if let [one] = chosen.as_slice() {
        menu.push(open(issues, one, weak));
        if let Some(follow) = follow(issues, one, weak) {
            menu.push(follow);
        }
    }
    menu
}

/// Mark read while any of the selection is unread, else Mark unread; the
/// count once there are several.
fn mark(issues: &Issues, chosen: &[String], weak: &WeakEntity<Issues>) -> MenuCommand {
    let unread = chosen.iter().any(|id| {
        issues
            .inbox
            .notification(id)
            .is_some_and(|item| !item.is_read)
    });
    let (verb, icon) = if unread {
        ("read", IconName::MailOpen)
    } else {
        ("unread", IconName::Mail)
    };
    let label = match chosen.len() {
        1 => format!("Mark {verb}"),
        count => format!("Mark {count} {verb}"),
    };
    let (weak, ids) = (weak.clone(), chosen.to_vec());
    MenuCommand::new(MenuGroup::Act, label, icon, move |_, cx| {
        _ = weak.update(cx, |this, cx| this.mark_inbox(ids.clone(), unread, cx));
    })
    .key(ToggleRead)
}

fn selection(issues: &Issues, id: &str, weak: &WeakEntity<Issues>) -> MenuCommand {
    let inbox = &issues.inbox;
    let label = if inbox.selection.checking() && inbox.selection.contains(id) {
        "Remove from selection"
    } else {
        "Add to selection"
    };
    let (weak, id) = (weak.clone(), id.to_owned());
    MenuCommand::new(
        MenuGroup::View,
        label,
        IconName::SquareCheck,
        move |_, cx| {
            _ = weak.update(cx, |this, cx| this.check_inbox_row(&id, cx));
        },
    )
    .key(ToggleCheck)
}

fn open(issues: &Issues, id: &str, weak: &WeakEntity<Issues>) -> MenuCommand {
    let reference = issues
        .inbox
        .notification(id)
        .map(|item| issues.inbox.records.reference(item))
        .filter(|reference| !reference.is_empty());
    let label = reference.map_or_else(
        || "Open".to_owned(),
        |reference| format!("Open {reference}"),
    );
    let (weak, id) = (weak.clone(), id.to_owned());
    MenuCommand::new(
        MenuGroup::Open,
        label,
        IconName::ArrowUpRight,
        move |_, cx| {
            _ = weak.update(cx, |this, cx| this.open_inbox_item(&id, cx));
        },
    )
    .key(Activate)
}

/// Follow or Unfollow the issue, once its detail says which applies.
fn follow(issues: &Issues, id: &str, weak: &WeakEntity<Issues>) -> Option<MenuCommand> {
    let item = issues.inbox.notification(id)?;
    let Some(Target::Issue(issue)) = Target::of(item) else {
        return None;
    };
    let following = issues.inbox.records.following(&issue)?;
    let reference = issues
        .inbox
        .records
        .get(&Target::Issue(issue.clone()))
        .and_then(Record::identifier)
        .unwrap_or_default()
        .to_owned();
    let (verb, icon) = if following {
        ("Unfollow", IconName::BellOff)
    } else {
        ("Follow", IconName::Bell)
    };
    let weak = weak.clone();
    Some(MenuCommand::new(
        MenuGroup::Act,
        format!("{verb} {reference}").trim_end().to_owned(),
        icon,
        move |_, cx| {
            _ = weak.update(cx, |this, cx| {
                this.set_inbox_following(issue.clone(), !following, cx)
            });
        },
    ))
}
