use super::linked::row;
use gpui_kit::component::Disableable as _;
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, InteractiveElement as _, IntoElement, ParentElement as _, Styled as _,
    TestSupportExt as _,
};
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::{Tokens, feedback};
use subspace_framework::lucide::IconName;

use super::Documents;
use super::reader::reader;
use crate::Projects;

pub(crate) fn render(projects: &Projects, tokens: &Tokens, cx: &Context<Projects>) -> AnyElement {
    let docs = &projects.documents;
    let mut page = v_flex()
        .id("project-documents")
        .test_support()
        .min_w_0()
        .gap_3();
    if let Some(error) = &docs.error {
        page = page.child(feedback::empty_line(
            tokens,
            "project-documents-error",
            error.clone(),
        ));
    }
    if let Some(form) = &docs.form {
        return page
            .child(super::form::render(form, projects, cx))
            .into_any_element();
    }
    if let Some(document) = &docs.reader {
        return page
            .child(reader(document, projects.tab, tokens, cx))
            .into_any_element();
    }
    if docs.task.is_some() && docs.list.is_none() && docs.matches.is_none() {
        return page
            .child(feedback::loading_line(
                tokens,
                "project-documents-loading",
                "Loading documents…",
            ))
            .into_any_element();
    }
    page.child(super::catalogue::toolbar(docs, cx))
        .child(if docs.issues {
            super::catalogue::results(docs, tokens, cx)
        } else if docs.choosing {
            candidates(docs, tokens, cx)
        } else {
            documents(docs, tokens, cx)
        })
        .into_any_element()
}

fn documents(docs: &Documents, tokens: &Tokens, cx: &Context<Projects>) -> AnyElement {
    let busy = docs.busy();
    let refresh = button("project-documents-refresh", "Reload documents")
        .disabled(busy)
        .on_click(cx.listener(|this, _, _, cx| this.read_documents(false, false, cx)));
    let mut actions = h_flex().gap_2().child(refresh);
    let Some(list) = &docs.list else {
        return actions.into_any_element();
    };
    if list.can_create.unwrap_or(list.can_change_references) {
        actions = actions.child(
            action_button(
                "project-document-add",
                Intent::Primary,
                Some(IconName::Plus),
                "New document",
            )
            .disabled(busy)
            .on_click(cx.listener(|this, _, window, cx| this.new_document(window, cx))),
        );
    }
    if list.can_change_references {
        actions = actions.child(
            button("project-document-attach", "Attach existing")
                .disabled(busy)
                .on_click(cx.listener(|this, _, _, cx| this.read_documents(true, false, cx))),
        );
    }
    v_flex()
        .gap_2()
        .child(actions)
        .when(list.items.is_empty(), |page| {
            page.child(feedback::empty_line(
                tokens,
                "project-documents-empty",
                if docs.title.is_empty() {
                    "No documents linked yet"
                } else {
                    "No matching documents"
                },
            ))
        })
        .children(
            list.items
                .iter()
                .map(|item| row(item, false, busy, tokens, cx)),
        )
        .when(list.next_cursor.is_some(), |page| {
            page.child(more(false, busy, cx))
        })
        .into_any_element()
}

fn candidates(docs: &Documents, tokens: &Tokens, cx: &Context<Projects>) -> AnyElement {
    let busy = docs.busy();
    let back = button("project-attach-back", "Back to documents")
        .disabled(busy)
        .on_click(cx.listener(|this, _, _, cx| this.read_documents(false, false, cx)));
    let page = v_flex().gap_2().child(back);
    let Some(list) = &docs.candidates else {
        return page
            .when(!busy, |page| {
                page.child(
                    button("project-attach-retry", "Reload available documents").on_click(
                        cx.listener(|this, _, _, cx| this.read_documents(true, false, cx)),
                    ),
                )
            })
            .into_any_element();
    };
    page.when(list.items.is_empty(), |page| {
        page.child(feedback::empty_line(
            tokens,
            "project-document-candidates-empty",
            "No documents available to attach",
        ))
    })
    .children(
        list.items
            .iter()
            .map(|item| row(item, true, busy || !list.can_change_references, tokens, cx)),
    )
    .when(list.next_cursor.is_some(), |page| {
        page.child(more(true, busy, cx))
    })
    .into_any_element()
}

fn more(candidates: bool, busy: bool, cx: &Context<Projects>) -> impl IntoElement {
    button("project-documents-more", "Load more")
        .disabled(busy)
        .on_click(cx.listener(move |this, _, _, cx| this.read_documents(candidates, true, cx)))
}

pub(super) fn button(
    id: impl Into<gpui_kit::ElementId>,
    label: &'static str,
) -> subspace_framework::dashboard::icon_button::IconButton {
    action_button(id, Intent::Quiet, None, label)
}
