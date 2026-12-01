//! How the queue draws: its navigator row, the queued prompts by
//! repository in the pane, the selection in the inspector, and the
//! confirmation that shows the combined prompt before it is sent.

use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::{Disableable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, ClickEvent, Context, InteractiveElement as _, IntoElement as _, ParentElement as _,
    SharedString, StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, div,
};
use subspace_framework::client_github::copilot_agents::MAX_PROMPT_UTF16;
use subspace_framework::core::copilot_task_queue::QueuedPrompt;
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::rich;
use subspace_framework::dashboard::workspace::{self, NavRow, Toolbar};
use subspace_framework::dashboard::{Tokens, dates, feedback};
use subspace_framework::lucide::IconName;

use super::confirm::{plural, thousands};
use super::{groups, preview};
use crate::CopilotAgents;

/// The navigator row, the tab and the inspector share one name and glyph.
pub(crate) const QUEUE_LABEL: &str = "Queue";
pub(crate) const QUEUE_ICON: IconName = IconName::ListTodo;
pub(crate) const QUEUE_NAV_ID: &str = "github-copilot-agents-nav-queue";
pub(crate) const QUEUE_PAGE_ID: &str = "github-copilot-agents-queue";
pub(crate) const QUEUE_INSPECTOR_ID: &str = "github-copilot-agents-queue-inspector";
pub(crate) const REMOVE_ID: &str = "github-copilot-agents-queue-remove";
pub(crate) const SEND_ID: &str = "github-copilot-agents-queue-send";
pub(crate) const DIALOG_ID: &str = "github-copilot-agents-queue-dialog";
pub(crate) const ALLOW_ID: &str = "github-copilot-agents-queue-allow";
pub(crate) const CANCEL_ID: &str = "github-copilot-agents-queue-cancel";
pub(crate) const START_ID: &str = "github-copilot-agents-queue-start";
const EMPTY: &str = "Nothing is queued. Prompts that other Spaces queue for Copilot show here.";
const NOTHING_SELECTED: &str = "Select queued prompts to send them as one task.";

/// A queued item's checkbox id.
pub(crate) fn item_id(id: &str) -> SharedString {
    format!("github-copilot-agents-queue-item:{id}").into()
}

/// A repository's Select all checkbox id.
pub(crate) fn repo_id(repo: &str) -> SharedString {
    format!("github-copilot-agents-queue-repo:{}", repo.to_lowercase()).into()
}

// qual:allow(coupling, oi) reason: "One file per concern of the Copilot Agents dashboard; this one draws the queue."
impl CopilotAgents {
    /// The navigator's Queue row, after the views.
    pub(crate) fn queue_nav_row(&self, cx: &Context<Self>) -> NavRow {
        let count = self.queue.items.len();
        NavRow::new(QUEUE_NAV_ID, QUEUE_LABEL)
            .icon(QUEUE_ICON)
            .count(count.to_string())
            .selected(self.queue.showing)
            .quiet(count == 0)
            .on_click(cx.listener(|this, _, _, cx| {
                this.show_queue(true, cx);
                this.show_list(cx);
            }))
    }

    /// The queued prompts by repository, each with its checkbox.
    pub(crate) fn queue_page(&self, cx: &mut Context<Self>) -> AnyElement {
        let tokens = Tokens::current(cx);
        let page = v_flex()
            .id(QUEUE_PAGE_ID)
            .test_support()
            .size_full()
            .min_h_0()
            .overflow_y_scroll()
            .text_size(tokens.row_font)
            .text_color(tokens.fg);
        if let Some(error) = &self.queue.error {
            return page
                .child(
                    div()
                        .px(workspace::text_edge(&tokens))
                        .py_2()
                        .text_color(tokens.red)
                        .child(rich::plain_text("github-copilot-agents-queue-error", error)),
                )
                .into_any_element();
        }
        if self.queue.items.is_empty() {
            return page
                .child(feedback::empty_line(
                    &tokens,
                    "github-copilot-agents-queue-empty",
                    if self.queue.loaded {
                        EMPTY
                    } else {
                        "Reading the queue…"
                    },
                ))
                .into_any_element();
        }
        let now = chrono::Utc::now();
        let mut page = page;
        for (repo, items) in groups(&self.queue.items) {
            page = page.child(self.repo_header(&repo, &items, &tokens, cx));
            for item in items {
                page = page.child(self.item_row(item, now, &tokens, cx));
            }
        }
        page.into_any_element()
    }

    /// Queue navigation and actions remain available when either dock is hidden.
    pub(crate) fn queue_toolbar(&self, cx: &mut Context<Self>) -> Toolbar {
        Toolbar::new("github-copilot-agents-queue-toolbar")
            .leading(
                action_button(
                    "github-copilot-agents-queue-back-to-list",
                    Intent::Neutral,
                    Some(IconName::ArrowLeft),
                    "All tasks and chats",
                )
                .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                    this.show_queue(false, cx);
                    this.show_list(cx);
                })),
            )
            .trailing(queue_toolbar_tail(
                self.inspector_open,
                self.queue_footer(self.queue.combined().is_ok(), cx),
            ))
    }

    /// A repository's header: its name with Select all, and its count.
    fn repo_header(
        &self,
        repo: &str,
        items: &[&QueuedPrompt],
        tokens: &Tokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let chosen = items
            .iter()
            .filter(|item| self.queue.selected.contains(&item.id))
            .count();
        let name = repo.to_owned();
        h_flex()
            .w_full()
            .gap_2()
            .px(workspace::text_edge(tokens))
            .h(tokens.row_height)
            .bg(tokens.sidebar)
            .border_b_1()
            .border_color(tokens.line)
            .child(
                Checkbox::new(repo_id(repo))
                    .label(repo.to_owned())
                    .accessibility_label(format!("Select all in {repo}"))
                    .checked(chosen == items.len())
                    .indeterminate(chosen > 0 && chosen < items.len())
                    .disabled(self.queue.sending())
                    .on_click(cx.listener(move |this, checked: &bool, _, cx| {
                        this.select_repository(&name, *checked, cx);
                    })),
            )
            .child(
                div()
                    .text_color(tokens.muted)
                    .child(items.len().to_string()),
            )
            .into_any_element()
    }

    /// One queued prompt: its checkbox and title, where it came from, when
    /// it was queued, and the first line of its prompt.
    fn item_row(
        &self,
        item: &QueuedPrompt,
        now: chrono::DateTime<chrono::Utc>,
        tokens: &Tokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = item.id.clone();
        let facts = format!(
            "{} · queued {}",
            item.source,
            dates::relative_time(&item.queued_at, now)
        );
        v_flex()
            .w_full()
            .gap_1()
            .px(workspace::text_edge(tokens))
            .py_2()
            .border_b_1()
            .border_color(tokens.line)
            .child(
                Checkbox::new(item_id(&item.id))
                    .label(item.title.clone())
                    .checked(self.queue.selected.contains(&item.id))
                    .disabled(self.queue.sending())
                    .on_click(cx.listener(move |this, checked: &bool, _, cx| {
                        this.select_queued(&id, *checked, cx);
                    })),
            )
            .child(div().text_color(tokens.muted).truncate().child(facts))
            .child(
                div()
                    .text_color(tokens.muted)
                    .truncate()
                    .child(preview(&item.prompt)),
            )
            .into_any_element()
    }

    /// The inspector while the queue shows: the selection, what it would
    /// send, and Remove and Send.
    pub(crate) fn queue_inspector(&self, cx: &mut Context<Self>) -> workspace::Inspector {
        let tokens = Tokens::current(cx);
        let inspector = workspace::Inspector::new(QUEUE_INSPECTOR_ID, QUEUE_LABEL).on_close(
            "Close inspector",
            cx.listener(|this, _: &ClickEvent, _, cx| this.toggle_inspector(cx)),
        );
        let selection = self.queue.selection();
        if selection.is_empty() {
            return inspector
                .child(feedback::empty_line(
                    &tokens,
                    "github-copilot-agents-queue-nothing",
                    NOTHING_SELECTED,
                ))
                .footer(self.queue_footer(false, cx));
        }
        let combined = self.queue.combined();
        let mut body = v_flex().gap_2().child(workspace::fact(
            "Selected",
            plural(selection.len(), "prompt"),
            cx,
        ));
        body = match &combined {
            Ok(combined) => body
                .child(workspace::fact("Repository", combined.repo.clone(), cx))
                .child(workspace::fact(
                    "Combined prompt",
                    format!(
                        "{} / {} characters",
                        thousands(combined.chars),
                        thousands(MAX_PROMPT_UTF16)
                    ),
                    cx,
                ))
                .when(combined.shared > 0, |body| {
                    body.child(workspace::fact(
                        "Shared sections",
                        format!("{} written once", combined.shared),
                        cx,
                    ))
                }),
            Err(error) => body.child(
                div()
                    .id("github-copilot-agents-queue-why")
                    .test_support()
                    .text_color(tokens.red)
                    .child(rich::plain_text(
                        "github-copilot-agents-queue-why-text",
                        &error.to_string(),
                    )),
            ),
        };
        inspector
            .child(body)
            .footer(self.queue_footer(combined.is_ok(), cx))
    }

    fn queue_footer(&self, can_send: bool, cx: &mut Context<Self>) -> AnyElement {
        let busy = self.queue.sending() || self.queue.confirm.is_some();
        h_flex()
            .flex_wrap()
            .gap_2()
            .child(
                action_button(REMOVE_ID, Intent::Reject, Some(IconName::Trash), "Remove")
                    .accessibility_label("Remove the selected prompts from the queue")
                    .disabled(busy || self.queue.selected.is_empty())
                    .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.remove_selected(cx))),
            )
            .child(
                action_button(
                    SEND_ID,
                    Intent::Primary,
                    Some(IconName::Send),
                    "Send as one task…",
                )
                .disabled(busy || !can_send)
                .on_click(cx.listener(|this, _: &ClickEvent, window, cx| {
                    this.open_send(window, cx);
                })),
            )
            .into_any_element()
    }
}

/// Use the inspector's existing footer when it is open; otherwise keep its
/// actions available in the Queue toolbar.
fn queue_toolbar_tail(inspector_open: bool, actions: AnyElement) -> AnyElement {
    if inspector_open {
        div().into_any_element()
    } else {
        actions
    }
}
