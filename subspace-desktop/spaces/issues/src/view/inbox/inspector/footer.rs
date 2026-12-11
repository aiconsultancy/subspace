//! The inspector's footers: Mark read or unread and Follow for one
//! notification; Mark read, Mark unread and Clear selection for several.

use gpui_kit::component::Disableable as _;
use gpui_kit::component::h_flex;
use gpui_kit::{AnyElement, Context, IntoElement as _, ParentElement as _, Styled as _};
use subspace_api_client::model::Notification;
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::lucide::IconName;

use crate::Issues;
use crate::inbox::Target;

/// One notification: Mark read or Mark unread, and Follow or Unfollow for
/// an issue.
pub(super) fn for_one(
    issues: &Issues,
    item: &Notification,
    target: &Option<Target>,
    cx: &mut Context<Issues>,
) -> AnyElement {
    let id = item.id.clone();
    let read = !item.is_read;
    let (label, icon) = if item.is_read {
        ("Mark unread", IconName::Mail)
    } else {
        ("Mark read", IconName::MailOpen)
    };
    let mark = action_button("issues-inbox-mark-one", Intent::Neutral, Some(icon), label)
        .on_click(cx.listener(move |this, _, _, cx| this.mark_inbox(vec![id.clone()], read, cx)));
    let follow = match target {
        Some(Target::Issue(issue)) => follow_button(issues, issue, cx),
        _ => None,
    };
    h_flex()
        .flex_wrap()
        .gap_2()
        .child(mark)
        .children(follow)
        .into_any_element()
}

/// Follow or Unfollow, once the issue says which applies.
fn follow_button(issues: &Issues, issue: &str, cx: &mut Context<Issues>) -> Option<AnyElement> {
    let following = issues.inbox.records.following(issue)?;
    let (label, icon) = if following {
        ("Unfollow", IconName::BellOff)
    } else {
        ("Follow", IconName::Bell)
    };
    let issue = issue.to_owned();
    Some(
        action_button("issues-inbox-follow", Intent::Neutral, Some(icon), label)
            .on_click(cx.listener(move |this, _, _, cx| {
                this.set_inbox_following(issue.clone(), !following, cx);
            }))
            .into_any_element(),
    )
}

/// Several notifications: Mark read, Mark unread and Clear selection.
pub(super) fn for_several(
    ids: &[String],
    unread: usize,
    count: usize,
    cx: &mut Context<Issues>,
) -> AnyElement {
    let (read, unread_ids) = (ids.to_vec(), ids.to_vec());
    h_flex()
        .flex_wrap()
        .gap_2()
        .child(
            action_button(
                "issues-inbox-mark-read",
                Intent::Neutral,
                Some(IconName::MailOpen),
                "Mark read",
            )
            .disabled(unread == 0)
            .on_click(cx.listener(move |this, _, _, cx| this.mark_inbox(read.clone(), true, cx))),
        )
        .child(
            action_button(
                "issues-inbox-mark-unread",
                Intent::Neutral,
                Some(IconName::Mail),
                "Mark unread",
            )
            .disabled(unread == count)
            .on_click(
                cx.listener(move |this, _, _, cx| this.mark_inbox(unread_ids.clone(), false, cx)),
            ),
        )
        .child(
            action_button(
                "issues-inbox-clear-selection",
                Intent::Quiet,
                Some(IconName::X),
                "Clear selection",
            )
            .on_click(cx.listener(|this, _, _, cx| this.clear_inbox_selection(cx))),
        )
        .into_any_element()
}
