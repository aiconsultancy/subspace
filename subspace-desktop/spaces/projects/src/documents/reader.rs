use crate::{ProjectSection, Projects};
use gpui_kit::component::v_flex;
use gpui_kit::{Context, IntoElement, ParentElement as _, Styled as _, div};
use subspace_api_client::documents::DocumentContent;
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    rich,
    row_menu::MenuChat,
};
use subspace_framework::lucide::IconName;
pub(super) fn reader(
    document: &DocumentContent,
    section: ProjectSection,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> impl IntoElement {
    v_flex()
        .gap_3()
        .child(
            action_button(
                "project-document-back",
                Intent::Quiet,
                Some(IconName::ArrowLeft),
                if section == ProjectSection::Overview {
                    "Back to overview"
                } else {
                    "Back to documents"
                },
            )
            .on_click(cx.listener(|this, _, _, cx| {
                this.documents.reader = None;
                cx.notify();
            })),
        )
        .child(
            div()
                .text_size(tokens.heading_font)
                .text_color(tokens.fg_strong)
                .child(document.title.clone()),
        )
        .child(
            div()
                .text_color(tokens.muted)
                .child(format!("Revision {}", document.revision)),
        )
        .child(
            rich::rich_text(
                "project-document-content",
                rich::Format::Markdown,
                &document.content,
            )
            .chat(MenuChat::Off),
        )
}
