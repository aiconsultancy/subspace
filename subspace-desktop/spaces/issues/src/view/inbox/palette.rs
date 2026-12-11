//! The palette while the Inbox shows: the row menu's commands for the
//! selection, then the toolbar's filters and Mark N read. Each runs the
//! handler its key, menu or button runs. The shell's Reload reads the Inbox
//! again.

use gpui_kit::{App, Context, WeakEntity, Window};
use subspace_framework::dashboard::{PaletteCommand, PaletteOption, SubList};
use subspace_issues_core::inbox::Chip;

use super::menu::{self, FollowChoice};
use super::toolbar::{self, ALL_TYPES, FROM, SHOWN};
use crate::Issues;

/// The Inbox's commands, after the views the palette switches to.
pub(crate) fn commands(issues: &Issues) -> Vec<PaletteCommand> {
    let weak = &issues.weak;
    let filter = &issues.inbox.filter;
    let mut commands = selection(issues, weak);
    commands.extend([
        choice(
            ("Show unread or all…", "Show"),
            &SHOWN,
            filter.shown,
            weak,
            Issues::set_inbox_shown,
        ),
        choice(
            ("Filter sender…", "From"),
            &FROM,
            filter.from,
            weak,
            Issues::set_inbox_from,
        ),
        types(issues, weak),
        important(issues, weak),
    ]);
    commands.extend(mark_matching(issues, weak));
    commands
}

/// What a command runs: `act` on the board, with the keys back on the rows.
fn run(
    weak: &WeakEntity<Issues>,
    act: impl Fn(&mut Issues, &mut Context<Issues>) + 'static,
) -> impl Fn(&mut Window, &mut App) + 'static {
    let weak = weak.clone();
    move |window, cx| {
        _ = weak.update(cx, |this, cx| {
            this.focus_list(window, cx);
            act(this, cx);
        });
    }
}

/// Mark read or unread for the selection, the focused row joining or
/// leaving it, and Open and Follow for a selection of one, as the row menu
/// offers them.
fn selection(issues: &Issues, weak: &WeakEntity<Issues>) -> Vec<PaletteCommand> {
    let chosen = issues.chosen_inbox_ids();
    let focus = issues.inbox.selection.focus();
    let mut commands: Vec<PaletteCommand> = mark(issues, &chosen, weak).into_iter().collect();
    commands.extend(focus.map(|id| {
        PaletteCommand::callback(
            menu::selection_label(issues, id),
            run(weak, Issues::check_inbox_focus),
        )
        .shortcut("x")
    }));
    if let [one] = chosen.as_slice() {
        commands.push(open(issues, one, weak));
        commands.extend(follow(issues, one, weak));
    }
    commands
}

/// Mark selected read while any of it is unread, else Mark selected unread,
/// as `u` does.
fn mark(issues: &Issues, chosen: &[String], weak: &WeakEntity<Issues>) -> Option<PaletteCommand> {
    let verb = if issues.inbox_mark_reads(chosen) {
        "read"
    } else {
        "unread"
    };
    let label = match chosen.len() {
        0 => return None,
        1 => format!("Mark selected {verb}"),
        count => format!("Mark {count} selected {verb}"),
    };
    Some(PaletteCommand::callback(label, run(weak, Issues::toggle_inbox_read)).shortcut("u"))
}

fn open(issues: &Issues, id: &str, weak: &WeakEntity<Issues>) -> PaletteCommand {
    let label = menu::open_label(issues, id);
    let id = id.to_owned();
    let act = move |this: &mut Issues, cx: &mut Context<Issues>| this.open_inbox_item(&id, cx);
    PaletteCommand::callback(label, run(weak, act)).shortcut("Enter")
}

fn follow(issues: &Issues, id: &str, weak: &WeakEntity<Issues>) -> Option<PaletteCommand> {
    let FollowChoice {
        label,
        issue,
        follow,
        ..
    } = menu::follow_for(issues, id)?;
    let act = move |this: &mut Issues, cx: &mut Context<Issues>| {
        this.set_inbox_following(issue.clone(), follow, cx);
    };
    Some(PaletteCommand::callback(label, run(weak, act)))
}

/// One of the toolbar's segments as a list to pick from, the current one
/// checked: the command's label and the list's placeholder, then the
/// segments.
fn choice<T: Copy + PartialEq + 'static>(
    (label, placeholder): (&str, &str),
    choices: &'static [(T, &'static str)],
    current: T,
    weak: &WeakEntity<Issues>,
    set: fn(&mut Issues, T, &mut Context<Issues>),
) -> PaletteCommand {
    let options = choices
        .iter()
        .map(|(value, name)| PaletteOption::new(*name, *name).checked(*value == current))
        .collect();
    let weak = weak.clone();
    let pick = move |picked: &gpui_kit::SharedString, _: &mut Window, cx: &mut App| {
        let found = choices.iter().find(|(_, name)| picked.as_ref() == *name);
        if let Some(&(value, _)) = found {
            _ = weak.update(cx, |this, cx| set(this, value, cx));
        }
    };
    PaletteCommand::sub(
        label.to_owned(),
        SubList::new(placeholder.to_owned(), options, pick),
    )
}

/// The type chips, or the Types menu, as a list: a pick turns a type on or
/// off, and All types clears them.
fn types(issues: &Issues, weak: &WeakEntity<Issues>) -> PaletteCommand {
    let chips = &issues.inbox.filter.chips;
    let every = PaletteOption::new(ALL_TYPES, "All types").checked(chips.is_empty());
    let each = Chip::ALL.into_iter().map(|chip| {
        let unread = format!("{} unread", toolbar::chip_count(issues, chip));
        PaletteOption::new(chip.label(), chip.label())
            .hint(unread)
            .checked(chips.contains(&chip))
    });
    let weak = weak.clone();
    let pick = move |picked: &gpui_kit::SharedString, _: &mut Window, cx: &mut App| {
        _ = weak.update(cx, |this, cx| toolbar::pick_type(this, picked, cx));
    };
    let options = std::iter::once(every).chain(each).collect();
    PaletteCommand::sub("Filter types…", SubList::new("Types", options, pick))
}

fn important(issues: &Issues, weak: &WeakEntity<Issues>) -> PaletteCommand {
    let label = if issues.inbox.filter.important {
        "Turn off Important only"
    } else {
        "Turn on Important only"
    };
    PaletteCommand::callback(label, run(weak, Issues::toggle_inbox_important))
}

/// Mark N read, while the filters match unread notifications.
fn mark_matching(issues: &Issues, weak: &WeakEntity<Issues>) -> Option<PaletteCommand> {
    let count = toolbar::matching_count(issues);
    (count > 0).then(|| {
        PaletteCommand::callback(
            format!("Mark {count} read"),
            run(weak, Issues::mark_inbox_matching),
        )
        .keywords("matching filters all")
    })
}
