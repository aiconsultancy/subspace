//! The Inbox's toolbar: Unread or All, who from, Important only and the type
//! chips lead; Refresh and Mark N read trail. In a narrow pane the chips
//! fold into a Types menu.

use gpui_kit::component::Disableable as _;
use gpui_kit::{
    AnyElement, Context, IntoElement as _, ParentElement as _, Styled as _, Window, div,
};
use subspace_api_client::model::NotificationFrom;
use subspace_framework::dashboard::action::{Intent, action_button, menu_button};
use subspace_framework::dashboard::menu::{MenuContents, MenuEvent, MenuOption};
use subspace_framework::dashboard::segmented::{self, Segment};
use subspace_framework::dashboard::tokens::ButtonRole;
use subspace_framework::dashboard::workspace::Toolbar;
use subspace_framework::dashboard::{Glyph, Tokens, Tone, badge};
use subspace_framework::lucide::{IconName, SvgIcon};
use subspace_issues_core::inbox::{Chip, Shown};

use crate::Issues;

/// Below this pane width the chips fold into the Types menu.
const CHIPS_MIN_PANE_PX: f32 = 720.;
const TYPES_ANCHOR: &str = "issues-inbox-types";
/// The Types menu's value for every type.
pub(super) const ALL_TYPES: &str = "all";
/// The Unread and All segments, in order, with their names.
pub(super) const SHOWN: [(Shown, &str); 2] = [(Shown::Unread, "Unread"), (Shown::All, "All")];
/// The From segments, in order, with their names: everyone, people, agents.
pub(super) const FROM: [(Option<NotificationFrom>, &str); 3] = [
    (None, "All"),
    (Some(NotificationFrom::People), "People"),
    (Some(NotificationFrom::Agents), "Agents"),
];

/// The Inbox toolbar, after what the hidden navigator would hold.
pub(in crate::view) fn toolbar(
    issues: &Issues,
    toolbar: Toolbar,
    cx: &mut Context<Issues>,
) -> Toolbar {
    let tokens = Tokens::current(cx);
    let toolbar = toolbar
        .leading(shown(issues, &tokens, cx))
        .leading(from(issues, &tokens, cx))
        .leading(important(issues, cx));
    let narrow = issues.pane_width(&tokens, cx) < CHIPS_MIN_PANE_PX;
    let toolbar = if narrow {
        toolbar.leading(types_button(issues, cx))
    } else {
        issues.inbox.chips().fold(toolbar, |toolbar, chip| {
            toolbar.leading(chip_button(issues, chip, &tokens, cx))
        })
    };
    toolbar
        .trailing(super::super::shell::refresh_button(cx))
        .trailing(mark_matching(issues, cx))
}

fn shown(issues: &Issues, tokens: &Tokens, cx: &mut Context<Issues>) -> AnyElement {
    let selected = SHOWN
        .iter()
        .position(|(shown, _)| *shown == issues.inbox.filter.shown);
    let weak = cx.weak_entity();
    segmented::control(
        "issues-inbox-shown",
        SHOWN.map(|(shown, name)| match (shown, &issues.inbox.counts) {
            (Shown::Unread, Some(counts)) => Segment::new(format!("Unread {}", counts.total())),
            _ => Segment::new(name),
        }),
        selected,
        tokens,
        move |index, _, _, cx| {
            let shown = SHOWN
                .get(index)
                .map(|(shown, _)| *shown)
                .unwrap_or_default();
            _ = weak.update(cx, |this, cx| this.set_inbox_shown(shown, cx));
        },
    )
    .into_any_element()
}

fn from(issues: &Issues, tokens: &Tokens, cx: &mut Context<Issues>) -> AnyElement {
    let selected = FROM
        .iter()
        .position(|(from, _)| *from == issues.inbox.filter.from);
    let weak = cx.weak_entity();
    let segments = FROM.map(|(from, name)| match from {
        Some(NotificationFrom::People) => Segment::new(name).icon(IconName::Users),
        Some(NotificationFrom::Agents) => Segment::new(name).icon(IconName::Bot),
        None => Segment::new(name),
    });
    let control = segmented::control(
        "issues-inbox-from",
        segments,
        selected,
        tokens,
        move |index, _, _, cx| {
            let from = FROM.get(index).and_then(|(from, _)| *from);
            _ = weak.update(cx, |this, cx| this.set_inbox_from(from, cx));
        },
    );
    gpui_kit::component::h_flex()
        .gap_1p5()
        .child(
            div()
                .text_size(tokens.secondary_size())
                .text_color(tokens.muted)
                .child("From"),
        )
        .child(control)
        .into_any_element()
}

fn important(issues: &Issues, cx: &mut Context<Issues>) -> AnyElement {
    action_button(
        "issues-inbox-important",
        Intent::Quiet,
        Some(IconName::Star),
        issues.inbox.counts.as_ref().map_or_else(
            || "Important only".to_owned(),
            |counts| format!("Important only {}", counts.important()),
        ),
    )
    .role(ButtonRole::Toolbar)
    .latched(issues.inbox.filter.important)
    .tooltip("Mentions, assignments and anything from a person")
    .on_click(cx.listener(|this, _, _, cx| this.toggle_inbox_important(cx)))
    .into_any_element()
}

/// A type's chip, latched while chosen, with its unread count under the
/// other filters.
fn chip_button(
    issues: &Issues,
    chip: Chip,
    tokens: &Tokens,
    cx: &mut Context<Issues>,
) -> AnyElement {
    let filter = &issues.inbox.filter;
    let count = chip_count(issues, chip);
    action_button(
        format!("issues-inbox-chip:{}", chip.label()),
        Intent::Neutral,
        Some(chip_glyph(chip)),
        chip.label(),
    )
    .role(ButtonRole::Toolbar)
    .latched(filter.chips.contains(&chip))
    .accessibility_label(format!("{}, {count} unread", chip.label()))
    .child(
        div()
            .text_size(tokens.caption_size())
            .text_color(tokens.muted)
            .child(count.to_string()),
    )
    .on_click(cx.listener(move |this, _, _, cx| this.toggle_inbox_chip(chip, cx)))
    .into_any_element()
}

/// A type's unread count under the other filters.
pub(super) fn chip_count(issues: &Issues, chip: Chip) -> usize {
    let filter = &issues.inbox.filter;
    issues
        .inbox
        .counts
        .as_ref()
        .map_or(0, |counts| counts.chip(chip, filter))
}

// qual:allow(dry, boilerplate) reason: "The one place a chip's glyph is chosen; the chips live in the UI-free core, which cannot name icons."
pub(super) fn chip_glyph(chip: Chip) -> SvgIcon {
    match chip {
        Chip::MentionsAndAssignments => IconName::AtSign,
        Chip::StateChanges => IconName::ArrowRightLeft,
        Chip::Comments => IconName::MessageSquare,
        Chip::Decisions => IconName::Scale,
        Chip::Documents => IconName::FileText,
    }
}

/// The chips folded into one menu: All types, or how many are chosen.
fn types_button(issues: &Issues, cx: &mut Context<Issues>) -> AnyElement {
    let chosen = issues.inbox.filter.chips.len();
    let label = if chosen == 0 {
        "All types".to_owned()
    } else {
        format!("Types · {chosen}")
    };
    let button = menu_button(
        "issues-inbox-types-button",
        IconName::ListFilter,
        label,
        chosen > 0,
    )
    .on_click(cx.listener(|this, _, window, cx| open_types(this, window, cx)));
    issues.menu_anchors.trigger(TYPES_ANCHOR, button, cx)
}

fn types_options(issues: &Issues) -> Vec<MenuOption> {
    let chips = &issues.inbox.filter.chips;
    let every = MenuOption::new(ALL_TYPES, "All types").checked(chips.is_empty());
    // A type's count takes the icon slot: the popup is too narrow for the
    // longest type with its count after it.
    let each = issues.inbox.chips().map(|chip| {
        let count = Glyph::new(badge::count_label(chip_count(issues, chip)), Tone::Muted);
        MenuOption::new(chip.label(), chip.label())
            .icon(count)
            .checked(chips.contains(&chip))
    });
    std::iter::once(every).chain(each).collect()
}

/// Several types can be chosen in turn, so the menu stays open after a pick.
fn open_types(issues: &mut Issues, window: &mut Window, cx: &mut Context<Issues>) {
    let contents = MenuContents::new("Types", "Find a type", types_options(issues)).keep_open(true);
    let anchor = issues.menu_anchors.anchor(TYPES_ANCHOR, cx);
    let Some(menu) = issues.menu_anchors.open(anchor, contents, window, cx) else {
        return;
    };
    cx.subscribe_in(&menu, window, |this, menu, event: &MenuEvent, _, cx| {
        match event {
            MenuEvent::Query(_) => return,
            MenuEvent::Pick(value) => {
                pick_type(this, value, cx);
                let options = types_options(this);
                menu.update(cx, |menu, cx| menu.set_options(options, cx));
            }
            MenuEvent::Close => this.menu = None,
        }
        cx.notify();
    })
    .detach();
    issues.menu = Some(menu);
    cx.notify();
}

/// A picked type turns its chip on or off; All types clears them.
pub(super) fn pick_type(issues: &mut Issues, value: &str, cx: &mut Context<Issues>) {
    match issues.inbox.chips().find(|chip| chip.label() == value) {
        Some(chip) => issues.toggle_inbox_chip(chip, cx),
        None => issues.clear_inbox_chips(cx),
    }
}

/// How many unread notifications the filters match: Mark N read's N.
pub(super) fn matching_count(issues: &Issues) -> usize {
    let inbox = &issues.inbox;
    inbox
        .counts
        .as_ref()
        .map_or(0, |counts| counts.matching(&inbox.filter))
}

/// Mark N read: every unread notification the filters match.
fn mark_matching(issues: &Issues, cx: &mut Context<Issues>) -> AnyElement {
    let count = matching_count(issues);
    let (label, tooltip) = if count == 0 {
        (
            "Mark read".to_owned(),
            "No unread notifications match these filters".to_owned(),
        )
    } else {
        (
            format!("Mark {count} read"),
            format!("Mark the {count} unread notifications that match these filters as read"),
        )
    };
    action_button(
        "issues-inbox-mark",
        Intent::Neutral,
        Some(IconName::CheckCheck),
        label,
    )
    .tooltip(tooltip)
    .disabled(count == 0)
    .on_click(cx.listener(|this, _, _, cx| this.mark_inbox_matching(cx)))
    .into_any_element()
}
