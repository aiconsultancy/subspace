//! An Inbox jump belongs to this single visit. Stop paging on a failed
//! read, a change of tab, or after four additional pages of activity.
use gpui_kit::{Context, ScrollAnchor, Window};
use subspace_api_client::hub::IssueSnapshot;
use subspace_framework::dashboard::{DashboardEvent, Toast};

use super::IssueView;
use crate::{Issues, requests::Request};

pub(crate) struct Jump {
    id: String,
    remaining: u8,
    anchor: Option<ScrollAnchor>,
}

impl IssueView {
    pub(crate) fn jump_to_comment(&mut self, id: Option<String>) {
        self.jump = id.map(|id| Jump {
            id,
            remaining: 4,
            anchor: None,
        });
    }

    pub(crate) fn comment_anchor(&self, id: &str) -> Option<ScrollAnchor> {
        self.jump
            .as_ref()
            .filter(|jump| jump.id == id)?
            .anchor
            .clone()
    }

    pub(crate) fn scroll_to_comment(&self, window: &mut Window, cx: &mut Context<Issues>) {
        let Some(jump) = self.jump.as_ref().filter(|jump| jump.anchor.is_some()) else {
            return;
        };
        let id = jump.id.clone();
        cx.on_next_frame(window, move |this, window, cx| {
            if let Some(anchor) = this.issue_view.comment_anchor(&id) {
                anchor.scroll_to(window, cx);
                this.issue_view.jump = None;
                cx.notify();
            }
        });
    }
}

// qual:allow(coupling, oi) reason: "Timeline paging and the visit-specific scroll request belong to the Issues board."
impl Issues {
    pub(super) fn find_inbox_comment(&mut self, issue: &IssueSnapshot, cx: &mut Context<Self>) {
        let Some(jump) = self.issue_view.jump.as_mut() else {
            return;
        };
        let read = issue.timeline();
        if jump.anchor.is_some() || read.loading() || read.error().is_some() {
            return;
        }
        let Some(page) = read.page() else { return };
        let timeline = &mut self.issue_view.timeline;
        if timeline
            .filtered(&page.items)
            .any(|event| event.comment.as_ref().is_some_and(|c| c.id == jump.id))
        {
            timeline.show_all_loaded(&page.items);
            jump.anchor = Some(ScrollAnchor::for_handle(self.issue_view.scroll.clone()));
        } else if page.next_cursor.is_some() && jump.remaining > 0 {
            jump.remaining -= 1;
            self.request(Request::MoreTimeline(0), cx);
        } else {
            self.issue_view.jump = None;
            cx.emit(DashboardEvent::Toast(Toast::info(
                "Couldn’t find the comment in recent activity.",
            )));
        }
    }
}
