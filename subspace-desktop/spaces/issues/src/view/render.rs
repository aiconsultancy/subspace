use super::shell::{self, Head};
use super::{Issues, Tokens, body_element, issue};
use crate::keys;
use crate::modal::IssueModal;
use crate::navigator::Pane;
use gpui_kit::component::v_flex;
use gpui_kit::{
    AnyElement, Context, InteractiveElement as _, IntoElement, KeyContext, ParentElement as _,
    Render, Styled as _, TestSupportExt as _, Window, div,
};
use subspace_framework::dashboard::workspace::text_edge;
use subspace_framework::dashboard::{DASHBOARD_CONTEXT, list};
use subspace_issues_core::scope::{self, Body};
pub(crate) fn shows_list_search(issues: &Issues) -> bool {
    issues.issue_view.snapshot.is_none()
        && !matches!(
            issues.blocking_modal(),
            Some(IssueModal::Editor | IssueModal::ProjectMove)
        )
        && list_head(issues, &scope::body(&issues.access, &issues.listing)) == Head::List
}

impl Render for Issues {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let identity = subspace_framework::dashboard::Dashboard::find_documents(self, cx).0;
        let content = content(self, window, cx);
        subspace_framework::dashboard::find_in_page::identified(identity, true, content, cx)
    }
}
fn content(issues: &mut Issues, window: &mut Window, cx: &mut Context<Issues>) -> AnyElement {
    issues.width = f32::from(window.viewport_size().width);
    let tokens = Tokens::current(cx);
    issues.text_edge = text_edge(&tokens);
    if let Some(page) = special_page(issues, &tokens, cx) {
        issues.peek = None;
        return page;
    }

    let body = scope::body(&issues.access, &issues.listing);
    let list_inspector_visible = matches!(body, Body::List)
        && matches!(issues.pane, Pane::List)
        && issues.issue_view.snapshot.is_none()
        && issues.shown_docks(&tokens, cx).inspector;
    issues.sync_peek(list_inspector_visible, cx);
    let mut context = KeyContext::new_with_defaults(cx.platform_info().os);
    context.add(DASHBOARD_CONTEXT);
    context.add(crate::ID);
    if issues.issue_view.snapshot.is_some() {
        context.add(keys::DETAIL_CONTEXT);
    }
    let root = keys::handlers(
        v_flex()
            .size_full()
            .relative()
            .key_context(context)
            .track_focus(&issues.focus),
        cx,
    )
    .bg(tokens.bg)
    .text_color(tokens.fg);
    if let Some(open) = &issues.issue_view.snapshot {
        let page = v_flex()
            .id("issue-page")
            .size_full()
            .child(issue::render(issues, open, &tokens, window, cx));
        let overlay = match issues.blocking_modal() {
            Some(IssueModal::Media) => crate::media::view::viewer(issues, cx),
            Some(IssueModal::Evidence) => crate::issue_evidence::dialog(issues, &tokens, cx),
            _ => None,
        };
        return root
            .child(issue::panel::behind_modal(page, overlay.is_some()).test_support())
            .children(overlay)
            .children(issues.menu_anchors.view())
            .into_any_element();
    }
    root.child(list_workspace(issues, &body, &tokens, window, cx))
        .children(issues.menu_anchors.view())
        .into_any_element()
}

/// The list's workspace: the issue list, the activity feed, an initiative
/// with no projects, or the screen that stands in for the list.
fn list_workspace(
    issues: &Issues,
    body: &Body,
    tokens: &Tokens,
    window: &mut Window,
    cx: &mut Context<Issues>,
) -> AnyElement {
    let head = list_head(issues, body);
    if crate::initiative::no_initiative_projects(issues) && issues.is_ready() {
        let state = no_projects_state(issues, tokens, cx);
        return shell::list(issues, state, head, cx);
    }
    if head == Head::Inbox {
        let inbox = super::inbox::list(issues, window, cx);
        return shell::list(issues, inbox, Head::Inbox, cx);
    }
    if head == Head::Activity {
        let feed = div()
            .flex_1()
            .min_h_0()
            .w_full()
            .child(list::render(issues, window, cx))
            .into_any_element();
        return shell::list(issues, feed, Head::Activity, cx);
    }
    let content = body_element(issues, body, tokens, window, cx);
    shell::list(issues, content, head, cx)
}

fn list_head(issues: &Issues, body: &Body) -> Head {
    if matches!(issues.pane, Pane::Inbox) && issues.is_ready() {
        Head::Inbox
    } else if matches!(issues.pane, Pane::Activity) && issues.is_ready() {
        Head::Activity
    } else if body.controls()
        || (crate::initiative::no_initiative_projects(issues) && issues.is_ready())
    {
        Head::List
    } else {
        Head::Bare
    }
}

fn special_page(board: &Issues, tokens: &Tokens, cx: &mut Context<Issues>) -> Option<AnyElement> {
    match board.blocking_modal() {
        Some(IssueModal::Document) => board
            .document
            .as_ref()
            .map(|document| crate::documents::reader(document, tokens, cx)),
        Some(IssueModal::ProjectMove) => Some(crate::project_move::view::render(board, tokens, cx)),
        Some(IssueModal::Editor) => Some(
            div()
                .id("issue-editor-root")
                .size_full()
                .test_support()
                .child(crate::editing::view::render(board, tokens, cx))
                .into_any_element(),
        ),
        _ => None,
    }
}

fn no_projects_state(issues: &Issues, tokens: &Tokens, cx: &mut Context<Issues>) -> AnyElement {
    if issues.not_a_member {
        return super::states::not_a_member(tokens, cx);
    }
    if let subspace_issues_core::listing::Status::Failed(failure) = issues.listing.status() {
        return super::states::render(&scope::Screen::Failed(failure.clone()), tokens, cx);
    }
    div()
        .px(text_edge(tokens))
        .py_3()
        .text_color(tokens.muted)
        .child("No active projects in this initiative")
        .into_any_element()
}
