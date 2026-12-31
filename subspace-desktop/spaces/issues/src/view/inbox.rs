//! The Inbox in the pane: notifications under day headings, two lines each,
//! with Show more after the last page. The toolbar's filters and the
//! inspector for what is selected live beside it.

mod inspector;
mod menu;
mod palette;
mod toolbar;

use gpui_kit::component::v_flex;
use gpui_kit::{
    AnyElement, Context, ElementId, Focusable as _, InteractiveElement as _, IntoElement as _,
    ParentElement as _, SharedString, StatefulInteractiveElement as _, Styled as _,
    TestSupportExt as _, Window, div,
};
use subspace_api_client::model::{Notification, NotificationType};
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::workspace::{NotificationGroup, NotificationRow, text_edge};
use subspace_framework::dashboard::{Tokens, feedback};
use subspace_framework::lucide::{IconName, SvgIcon};
use subspace_issues_core::inbox::{Day, Line, time_label};

use crate::Issues;
use crate::inbox::{self, PAGE, keys};

pub(super) use inspector::inspector;
pub(crate) use palette::commands as palette_commands;
pub(super) use toolbar::toolbar;

/// The Inbox list, or the state that stands in for it.
pub(super) fn list(issues: &Issues, window: &Window, cx: &mut Context<Issues>) -> AnyElement {
    let tokens = Tokens::current(cx);
    let inbox = &issues.inbox;
    let frame = keys::handlers(div().id("issues-inbox"), cx)
        .test_support()
        .key_context(keys::CONTEXT)
        .track_focus(&issues.focus_handle(cx))
        .flex()
        .flex_col()
        .flex_1()
        .min_h_0()
        .w_full();
    if inbox.rows.is_empty() {
        return frame.child(state(issues, &tokens, cx)).into_any_element();
    }
    let focused = issues.focus.is_focused(window);
    frame
        .children(failure(issues, &tokens, cx))
        .child(rows(issues, focused, &tokens, cx))
        .into_any_element()
}

/// The scrolling lines: day headings, rows and Show more.
fn rows(issues: &Issues, focused: bool, tokens: &Tokens, cx: &mut Context<Issues>) -> AnyElement {
    let inbox = &issues.inbox;
    let now = inbox::now();
    let lines: Vec<AnyElement> = inbox
        .lines(&now)
        .into_iter()
        .filter_map(|line| match line {
            Line::Day { day, count } => Some(heading(day, count, inbox.folded.contains(&day), cx)),
            Line::Row(_) => inbox.row_of(line).map(|item| {
                let id = item.id.clone();
                div()
                    .id(ElementId::Name(format!("issues-inbox-reach:{id}").into()))
                    .w_full()
                    .flex_shrink_0()
                    .on_hover(cx.listener(move |this, reached: &bool, _, cx| {
                        if *reached {
                            this.reach_inbox_row(&id, cx);
                        }
                    }))
                    .child(row(issues, item, focused, &now, cx))
                    .into_any_element()
            }),
        })
        .collect();
    v_flex()
        .id("issues-inbox-list")
        .flex_1()
        .min_h_0()
        .w_full()
        .overflow_y_scroll()
        .track_scroll(&inbox.scroll)
        .children(lines)
        .children(more(issues, tokens, cx))
        .into_any_element()
}

fn heading(day: Day, count: usize, folded: bool, cx: &mut Context<Issues>) -> AnyElement {
    NotificationGroup::new(
        format!("issues-inbox-day:{}", day.label()),
        day.label(),
        count,
    )
    .folded(folded)
    .on_toggle(cx.listener(move |this, _, _, cx| this.fold_inbox_day(day, cx)))
    .into_any_element()
}

fn row(
    issues: &Issues,
    item: &Notification,
    focused: bool,
    now: &chrono::DateTime<chrono::Local>,
    cx: &mut Context<Issues>,
) -> NotificationRow {
    let inbox = &issues.inbox;
    let selection = &inbox.selection;
    let reference = inbox.records.reference(item).to_owned();
    let kind = item.kind();
    let (click, check, pick) = (item.id.clone(), item.id.clone(), item.id.clone());
    let board = cx.entity().downgrade();
    NotificationRow::new(row_key(&item.id), item.title.clone())
        .sender(inbox::sender(item, &inbox.actors))
        .time(time_label(item.created_at, now))
        .unread(!item.is_read)
        .kind(
            glyph(kind),
            kind.is_some_and(NotificationType::names_the_person),
        )
        .accessible_label(row_label(item, &reference))
        .reference(reference)
        .body(item.body.clone())
        .selected(selection.contains(&item.id))
        .focused(focused && selection.checking() && selection.focus() == Some(item.id.as_str()))
        .checking(selection.checking())
        .on_click(cx.listener(move |this, event, _, cx| this.click_inbox_row(&click, event, cx)))
        .on_check(cx.listener(move |this, _, _, cx| this.check_inbox_row(&check, cx)))
        .on_menu_select(move |_, cx| {
            _ = board.update(cx, |this, cx| this.context_select_inbox_row(&pick, cx));
        })
        .menu(menu::builder(item.id.clone(), cx))
}

/// Follow or Unfollow for the issue, once its detail says which applies:
/// the verb, its icon and whether choosing it follows.
fn follow_choice(issues: &Issues, issue: &str) -> Option<(&'static str, IconName, bool)> {
    let following = issues.inbox.records.following(issue)?;
    Some(if following {
        ("Unfollow", IconName::BellOff, false)
    } else {
        ("Follow", IconName::Bell, true)
    })
}

/// The element key of a notification's row.
pub(crate) fn row_key(id: &str) -> SharedString {
    format!("issues-inbox-row:{id}").into()
}

/// What a screen reader says for a row: the record, its title and the
/// service's words, and whether it is unread.
fn row_label(item: &Notification, reference: &str) -> String {
    let unread = if item.is_read { "" } else { " Unread." };
    let reference = if reference.is_empty() {
        String::new()
    } else {
        format!("{reference}, ")
    };
    format!("{reference}{}, {}{unread}", item.title, item.body)
}

/// The glyph for a type; an unknown type gets a plain bell.
pub(super) fn glyph(kind: Option<NotificationType>) -> SvgIcon {
    match kind {
        Some(NotificationType::Mentioned) => IconName::AtSign,
        Some(NotificationType::IssueAssigned) => IconName::UserPlus,
        Some(NotificationType::IssueStateChanged) => IconName::ArrowRightLeft,
        Some(NotificationType::IssueCommentAdded) => IconName::MessageSquare,
        Some(NotificationType::DecisionAnswerChanged | NotificationType::DecisionCommentAdded) => {
            IconName::Scale
        }
        Some(NotificationType::DocumentCommentAdded | NotificationType::DocumentRevisionAdded) => {
            IconName::FileText
        }
        None => IconName::Bell,
    }
}

/// Show more, while the service has another page.
fn more(issues: &Issues, tokens: &Tokens, cx: &mut Context<Issues>) -> Option<AnyElement> {
    issues.inbox.next.as_ref()?;
    let button = action_button(
        "issues-inbox-more",
        Intent::Quiet,
        Some(IconName::ChevronDown),
        format!("Show {PAGE} more"),
    )
    .loading(issues.inbox.loading)
    .on_click(cx.listener(|this, _, _, cx| this.show_more_inbox(cx)));
    Some(
        div()
            .px(text_edge(tokens))
            .py_2()
            .child(button)
            .into_any_element(),
    )
}

/// A failed read over rows that stay.
fn failure(issues: &Issues, tokens: &Tokens, cx: &mut Context<Issues>) -> Option<AnyElement> {
    let message = issues.inbox.failure.clone()?;
    let retry = cx.listener(|this, _, _, cx| this.refresh_inbox(cx));
    Some(
        feedback::error_banner(
            tokens,
            "issues-inbox",
            "Couldn’t refresh the inbox",
            message,
            retry,
        )
        .into_any_element(),
    )
}

/// What stands in for an empty list: loading, a failed first read, or the
/// empty state for the filters.
fn state(issues: &Issues, tokens: &Tokens, cx: &mut Context<Issues>) -> AnyElement {
    let inbox = &issues.inbox;
    if inbox.loading {
        return feedback::empty(tokens, "issues-inbox-loading", "Loading the inbox…", "")
            .into_any_element();
    }
    if let Some(message) = inbox.failure.clone() {
        let retry = cx.listener(|this, _, _, cx| this.refresh_inbox(cx));
        return feedback::error_box(
            tokens,
            "issues-inbox",
            "Couldn’t load the inbox",
            message,
            retry,
        )
        .into_any_element();
    }
    let empty = inbox.filter.empty();
    let clear = empty.clear.then(|| {
        action_button(
            "issues-inbox-clear",
            Intent::Neutral,
            Some(IconName::X),
            "Clear filters",
        )
        .on_click(cx.listener(|this, _, _, cx| this.clear_inbox_filters(cx)))
    });
    feedback::empty_with_actions(tokens, "issues-inbox-empty", empty.title, empty.hint, clear)
        .into_any_element()
}
