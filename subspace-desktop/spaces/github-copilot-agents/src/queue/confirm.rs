//! The confirmation before queued prompts go to one task: the repository,
//! the size, the pull request switch, the combined prompt and Start.

use gpui_kit::component::{Disableable as _, FocusTrapElement as _, v_flex};
use gpui_kit::{
    AnyElement, ClickEvent, Context, InteractiveElement as _, IntoElement as _, ParentElement as _,
    Role, StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, div, px,
};
use subspace_framework::client_github::copilot_agents::MAX_PROMPT_UTF16;
use subspace_framework::dashboard::action::{Intent, dialog_button};
use subspace_framework::dashboard::dialog::{self, DialogWidth};
use subspace_framework::dashboard::rich;
use subspace_framework::dashboard::{Tokens, toggle};
use subspace_framework::lucide::IconName;

use super::view::{ALLOW_ID, CANCEL_ID, DIALOG_ID, START_ID};
use super::{CONFIRM_CONTEXT, CancelQueueSend, Confirm};
use crate::CopilotAgents;

/// Tallest the combined prompt grows in the confirmation before it scrolls.
const PROMPT_MAX_HEIGHT_PX: f32 = 380.;
/// Digits between the separators of a large number.
const GROUP_DIGITS: usize = 3;

// qual:allow(coupling, oi) reason: "One file per concern of the Copilot Agents Space; this one draws the send confirmation."
impl CopilotAgents {
    /// The confirmation over the Space, while a send is being confirmed.
    pub(crate) fn queue_dialog(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let confirm = self.queue.confirm.as_ref()?;
        let tokens = Tokens::current(cx);
        let frame = dialog::frame(&tokens, DialogWidth::D780, "Send as one Copilot task")
            .id(DIALOG_ID)
            .test_support()
            .role(Role::Dialog)
            .aria_label("Send as one Copilot task")
            .key_context(CONFIRM_CONTEXT)
            .focus_trap(DIALOG_ID, &confirm.focus)
            .on_action(cx.listener(|this, _: &CancelQueueSend, window, cx| {
                this.cancel_send(window, cx);
            }))
            .overflow_y_scroll()
            .text_color(tokens.fg)
            .text_size(tokens.row_font)
            .child(confirm_facts(confirm))
            .child(allow_control(confirm, &tokens, cx))
            .child(
                div()
                    .id("github-copilot-agents-queue-prompt")
                    .test_support()
                    .max_h(px(PROMPT_MAX_HEIGHT_PX))
                    .overflow_y_scroll()
                    .p_2()
                    .border_1()
                    .border_color(tokens.line)
                    .rounded(tokens.control_radius)
                    .child(rich::plain_text(
                        "github-copilot-agents-queue-prompt-text",
                        &confirm.combined.prompt,
                    )),
            )
            .children(confirm.error.as_ref().map(|error| {
                div().text_color(tokens.red).child(rich::plain_text(
                    "github-copilot-agents-queue-send-error",
                    error,
                ))
            }))
            .child(confirm_footer(confirm, cx));
        Some(dialog::backdrop(&tokens, frame))
    }
}

/// The pull request switch and what it means for the task.
fn allow_control(
    confirm: &Confirm,
    tokens: &Tokens,
    cx: &mut Context<CopilotAgents>,
) -> AnyElement {
    v_flex()
            .gap_1()
            .child(toggle::toggle_row(
                "Allow code changes and open a pull request",
                toggle::switch(ALLOW_ID, cx)
                    .checked(confirm.allow)
                    .disabled(confirm.sending)
                    .on_click(cx.listener(|this, checked: &bool, _, cx| {
                        this.set_send_allow(*checked, cx);
                    })),
            ))
            .child(div().text_color(tokens.muted).child(rich::plain_text(
                "github-copilot-agents-queue-allow-hint",
                if confirm.allow {
                    "Copilot works on a branch and opens a draft pull request. Each item's own Authority block still applies."
                } else {
                    "Copilot works on a branch without opening a pull request. Each item's own Authority block still applies."
                },
            )))
            .into_any_element()
}

fn confirm_facts(confirm: &Confirm) -> AnyElement {
    v_flex()
        .gap_1()
        .child(rich::plain_text(
            "github-copilot-agents-queue-repo",
            &format!("Repository: {}", confirm.combined.repo),
        ))
        .child(rich::plain_text(
            "github-copilot-agents-queue-size",
            &format!(
                "{} · {} / {} UTF-16 characters",
                plural(confirm.items.len(), "queued prompt"),
                thousands(confirm.combined.chars),
                thousands(MAX_PROMPT_UTF16)
            ),
        ))
        .into_any_element()
}

fn confirm_footer(confirm: &Confirm, cx: &mut Context<CopilotAgents>) -> AnyElement {
    let sending = confirm.sending;
    dialog::footer()
        .child(
            dialog_button(CANCEL_ID, Intent::Neutral, Some(IconName::X), "Cancel")
                .disabled(sending)
                .on_click(cx.listener(|this, _: &ClickEvent, window, cx| {
                    this.cancel_send(window, cx);
                })),
        )
        .child(
            dialog_button(
                START_ID,
                Intent::Primary,
                Some(IconName::Play),
                if sending {
                    "Starting…"
                } else {
                    "Start Copilot task"
                },
            )
            .loading(sending)
            .disabled(!confirm.can_start())
            .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.start_send(cx))),
        )
        .into_any_element()
}

/// "1 prompt", "3 prompts".
pub(super) fn plural(count: usize, noun: &str) -> String {
    match count {
        1 => format!("1 {noun}"),
        _ => format!("{count} {noun}s"),
    }
}

/// "60,000".
pub(super) fn thousands(value: usize) -> String {
    let digits = value.to_string();
    let mut out = String::new();
    for (index, digit) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(GROUP_DIGITS) {
            out.push(',');
        }
        out.push(digit);
    }
    out
}

#[cfg(test)]
mod format_tests {
    use super::{plural, thousands};

    #[test]
    fn counts_read_as_words_and_grouped_digits() {
        assert_eq!(plural(1, "prompt"), "1 prompt");
        assert_eq!(plural(3, "prompt"), "3 prompts");
        assert_eq!(thousands(0), "0");
        assert_eq!(thousands(999), "999");
        assert_eq!(thousands(60_000), "60,000");
        assert_eq!(thousands(1_234_567), "1,234,567");
    }
}
