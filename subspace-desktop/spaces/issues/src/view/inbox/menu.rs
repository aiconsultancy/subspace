//! A notification row's context menu. It acts on the selection, which a
//! right-click on a row outside it first makes that row alone, without
//! reading it: Open for one
//! row, Mark read or unread, adding the row to the selection or taking it
//! away, and Follow or Unfollow for one row about an issue.

use gpui_kit::{App, Context, WeakEntity, Window};
use subspace_framework::dashboard::Activate;
use subspace_framework::dashboard::row_menu::{GroupedMenu, MenuCommand, MenuGroup};
use subspace_framework::lucide::IconName;

use crate::Issues;
use crate::inbox::Target;
use crate::inbox::keys::{ToggleCheck, ToggleRead};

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
    let unread = issues.inbox_mark_reads(chosen);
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

/// Whether the row joins the selection or leaves it.
pub(super) fn selection_label(issues: &Issues, id: &str) -> &'static str {
    let selection = &issues.inbox.selection;
    if selection.checking() && selection.contains(id) {
        "Remove from selection"
    } else {
        "Add to selection"
    }
}

fn selection(issues: &Issues, id: &str, weak: &WeakEntity<Issues>) -> MenuCommand {
    let (weak, label) = (weak.clone(), selection_label(issues, id));
    let id = id.to_owned();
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

/// Open, with the record's identifier once it is read.
pub(super) fn open_label(issues: &Issues, id: &str) -> String {
    let reference = issues
        .inbox
        .notification(id)
        .map(|item| issues.inbox.records.reference(item))
        .filter(|reference| !reference.is_empty());
    reference.map_or_else(
        || "Open".to_owned(),
        |reference| format!("Open {reference}"),
    )
}

fn open(issues: &Issues, id: &str, weak: &WeakEntity<Issues>) -> MenuCommand {
    let (weak, label) = (weak.clone(), open_label(issues, id));
    let id = id.to_owned();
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

/// Follow or Unfollow a row's issue: what it says, its glyph, the issue and
/// whether it follows, if its detail says by now.
pub(super) struct FollowChoice {
    pub(super) label: String,
    pub(super) icon: IconName,
    pub(super) issue: String,
    pub(super) follow: Option<bool>,
}

/// Follow or Unfollow the row's issue, as its detail says. A menu keeps the
/// words it opened with, so while the detail is on its way it offers both,
/// and choosing it finds out which applies.
pub(super) fn follow_for(issues: &Issues, id: &str) -> Option<FollowChoice> {
    let item = issues.inbox.notification(id)?;
    let Some(target @ Target::Issue(issue)) = &Target::of(item) else {
        return None;
    };
    let records = &issues.inbox.records;
    let coming = item.record_identifier.is_some() && records.get(target).is_none();
    let (verb, icon, follow) = match super::follow_choice(issues, issue) {
        Some((verb, icon, follow)) => (verb, icon, Some(follow)),
        None if coming => ("Follow or unfollow", IconName::Bell, None),
        None => return None,
    };
    let (reference, issue) = (records.reference(item), issue.clone());
    Some(FollowChoice {
        label: format!("{verb} {reference}").trim_end().to_owned(),
        icon,
        issue,
        follow,
    })
}

fn follow(issues: &Issues, id: &str, weak: &WeakEntity<Issues>) -> Option<MenuCommand> {
    let FollowChoice {
        label,
        icon,
        issue,
        follow,
    } = follow_for(issues, id)?;
    let weak = weak.clone();
    Some(MenuCommand::new(
        MenuGroup::Act,
        label,
        icon,
        move |_, cx| {
            _ = weak.update(cx, |this, cx| {
                this.set_inbox_following(issue.clone(), follow, cx)
            });
        },
    ))
}
