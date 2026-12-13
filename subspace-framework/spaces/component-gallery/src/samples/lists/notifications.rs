//! An inbox of fixture notifications: two-line rows from a person and an
//! agent, under a heading that folds. A click selects a row and marks it
//! read; the check box, or Command-click, adds rows to a selection.

use gpui_kit::component::v_flex;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{App, ClickEvent, Context, Entity, ParentElement as _, Styled as _, Window};
use subspace_dashboard::Tokens;
use subspace_dashboard::row_menu::{GroupedMenu, MenuCommand, MenuGroup};
use subspace_dashboard::workspace::{NotificationGroup, NotificationRow, Sender};
use subspace_lucide::IconName;

use crate::ComponentGallery;
use crate::samples::{self, Sample, Values, bounded, sample};

const BOX: (f32, f32) = (420., 230.);
const SELECTED: &str = "notification-rows-selected";
const CHECKED: &str = "notification-rows-checked";
const READ: &str = "notification-rows-read";
const FOLDED: &str = "notification-rows-folded";
/// No row selected.
const NONE: usize = usize::MAX;

/// The fixture rows: title, sender, whether it is an agent, reference,
/// body, glyph, emphasis, time.
const ROWS: [(&str, &str, bool, &str, &str, IconName, bool, &str); 3] = [
    (
        "Draft the release checklist",
        "Grace Fixture",
        false,
        "EXA-12",
        "Grace Fixture mentioned you.",
        IconName::AtSign,
        true,
        "09:41",
    ),
    (
        "Tidy the settings copy",
        "Orbit Fixture",
        true,
        "EXA-7",
        "Orbit Fixture commented on an issue you follow.",
        IconName::MessageSquare,
        false,
        "08:12",
    ),
    (
        "Use one review queue",
        "Ada Fixture",
        false,
        "D-00002-EXA",
        "Ada Fixture changed a decision answer.",
        IconName::Scale,
        false,
        "28 Nov",
    ),
];

pub(crate) fn notification_rows(
    gallery: &ComponentGallery,
    tokens: &Tokens,
    _: &mut Window,
    cx: &mut Context<ComponentGallery>,
) -> Vec<Sample> {
    let values = gallery.retained.values.clone();
    let folded = samples::flag(&values, FOLDED, false, cx);
    let toggle = values.clone();
    let heading = NotificationGroup::new("gallery-sample:notification-today", "Today", ROWS.len())
        .folded(folded)
        .on_toggle(move |_, _, cx| samples::store_flag(&toggle, FOLDED, !folded, cx));
    let list = v_flex().size_full().child(heading).when(!folded, |list| {
        list.children((0..ROWS.len()).map(|index| row(&values, index, cx)))
    });
    vec![sample(
        "Unread from a person, read from an agent, selected, hover and checked rows, and a heading that folds",
        bounded(BOX, tokens, list),
    )]
}

fn row(values: &Entity<Values>, index: usize, cx: &App) -> NotificationRow {
    let (title, name, agent, reference, body, glyph, emphasis, time) = ROWS[index];
    let sender = if agent {
        Sender::Agent(name.into())
    } else {
        Sender::Person(name.into())
    };
    let bit = 1 << index;
    let selected = samples::number(values, SELECTED, NONE, cx);
    let checked = samples::number(values, CHECKED, 0, cx);
    let read = samples::number(values, READ, 0, cx);
    let checking = checked != 0;
    let chosen = if checking {
        checked & bit != 0
    } else {
        selected == index
    };
    let click = values.clone();
    let check = values.clone();
    let pick = values.clone();
    let menu = values.clone();
    NotificationRow::new(format!("gallery-sample:notification:{index}"), title)
        .sender(sender)
        .time(time)
        .unread(read & bit == 0 && index != 2)
        .kind(glyph, emphasis)
        .reference(reference)
        .body(body)
        .selected(chosen)
        .checking(checking)
        .on_click(move |event, _, cx| choose(&click, index, event, cx))
        .on_check(move |_, _, cx| toggle_check(&check, index, cx))
        .on_menu_select(move |_, cx| select(&pick, index, cx))
        .menu(move |_, _| {
            let values = menu.clone();
            GroupedMenu::new().with(MenuCommand::new(
                MenuGroup::Act,
                "Mark unread",
                IconName::Mail,
                move |_, cx| {
                    let read = samples::number(&values, READ, 0, cx);
                    samples::store_number(&values, READ, read & !bit, cx);
                },
            ))
        })
}

/// A click selects the row and marks it read; Command or Control adds it
/// to the selection instead.
fn choose(values: &Entity<Values>, index: usize, event: &ClickEvent, cx: &mut App) {
    if event.modifiers().secondary(cx) {
        return toggle_check(values, index, cx);
    }
    select(values, index, cx);
    let read = samples::number(values, READ, 0, cx);
    samples::store_number(values, READ, read | 1 << index, cx);
}

/// The row alone is selected, as a right-click on it does before its menu.
fn select(values: &Entity<Values>, index: usize, cx: &mut App) {
    samples::store_number(values, CHECKED, 0, cx);
    samples::store_number(values, SELECTED, index, cx);
}

fn toggle_check(values: &Entity<Values>, index: usize, cx: &mut App) {
    let checked = samples::number(values, CHECKED, 0, cx);
    samples::store_number(values, CHECKED, checked ^ 1 << index, cx);
}
