use super::{Projects, view::button};
use gpui_kit::component::{Disableable as _, h_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{AnyElement, Context, IntoElement, ParentElement as _, Styled as _, div};
use subspace_api_client::documents::ProjectDocument;
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
};
use subspace_framework::lucide::IconName;
/// Its document type, and whether new documents can still take that type.
pub(super) fn type_label(item: &ProjectDocument) -> Option<String> {
    let kind = item.document_type.as_ref()?;
    Some(if kind.is_active {
        kind.name.clone()
    } else {
        format!("{} · Retired", kind.name)
    })
}

pub(super) fn row(
    item: &ProjectDocument,
    attach: bool,
    busy: bool,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> AnyElement {
    let id = item.id.clone();
    let title = item.title.clone();
    let main = if attach {
        let label = if item.already_referenced {
            "Already attached"
        } else {
            "Attach"
        };
        h_flex()
            .gap_2()
            .min_w_0()
            .child(div().child(title))
            .child(
                button(format!("project-attach:{id}"), label)
                    .disabled(busy || item.already_referenced)
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.attach_project_document(id.clone(), cx)
                    })),
            )
            .into_any_element()
    } else {
        let document = item.clone();
        action_button(
            format!("project-document:{id}"),
            Intent::Quiet,
            Some(IconName::FileText),
            title,
        )
        .disabled(busy)
        .on_click(cx.listener(move |this, _, _, cx| {
            this.open_project_document(document.clone(), cx);
        }))
        .into_any_element()
    };
    h_flex()
        .min_w_0()
        .gap_3()
        .child(main)
        .children(type_label(item).map(|name| div().text_color(tokens.muted).child(name)))
        .child(
            div()
                .text_color(tokens.muted)
                .child(format!("Revision {}", item.revision_number)),
        )
        .when(item.archived_at.is_some(), |row| {
            row.child(div().text_color(tokens.muted).child("Archived"))
        })
        .into_any_element()
}
