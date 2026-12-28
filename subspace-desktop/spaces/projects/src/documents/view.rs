use super::row::{attach_row, open_row};
use gpui_kit::component::{Disableable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, Div, ElementId, InteractiveElement as _, IntoElement, ParentElement as _,
    SharedString, Styled as _, TestSupportExt as _,
};
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::icon_button::IconButton;
use subspace_framework::dashboard::{Tokens, feedback};
use subspace_framework::lucide::IconName;

use super::Documents;
use crate::Projects;

pub(crate) fn render(projects: &Projects, tokens: &Tokens, cx: &Context<Projects>) -> AnyElement {
    let docs = &projects.documents;
    let page = v_flex()
        .id("project-documents")
        .test_support()
        .min_w_0()
        .gap_3();
    if let Some(form) = form(projects, tokens, cx) {
        return page.child(form).into_any_element();
    }
    let page = page.children(error(docs, tokens));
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
            documents(projects, tokens, cx)
        })
        .into_any_element()
}

fn error(docs: &Documents, tokens: &Tokens) -> Option<Div> {
    let error = docs.error.clone()?;
    let line = feedback::empty_line(tokens, "project-documents-error", error);
    Some(line)
}

/// The form of a new document while it is open, in place of what it was
/// opened from.
pub(super) fn form(
    projects: &Projects,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> Option<AnyElement> {
    let docs = &projects.documents;
    let form = super::form::render(docs.form.as_ref()?, projects, tokens, cx);
    let page = v_flex().gap_3().children(error(docs, tokens)).child(form);
    Some(page.into_any_element())
}

fn documents(this: &Projects, tokens: &Tokens, cx: &Context<Projects>) -> AnyElement {
    let docs = &this.documents;
    let busy = docs.busy() || this.write_task.is_some();
    let refresh = button("project-documents-refresh", "Reload documents")
        .disabled(busy)
        .on_click(cx.listener(|this, _, _, cx| this.read_documents(false, false, cx)));
    let mut actions = h_flex().flex_wrap().gap_2().child(refresh);
    let Some(list) = &docs.list else {
        return actions.into_any_element();
    };
    if list.can_change_references {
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
        actions = actions.child(
            button("project-document-attach", "Attach existing")
                .disabled(busy)
                .on_click(cx.listener(|this, _, _, cx| this.read_documents(true, false, cx))),
        );
    }
    let page = v_flex().gap_2().child(actions);
    if docs.shows_tree() {
        return page
            .child(super::pages::render(this, &list.items, tokens, cx))
            .into_any_element();
    }
    page.when(list.items.is_empty(), |page| {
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
    .children(list.items.iter().map(|item| {
        let row = open_row("project-document", item, busy, tokens, cx);
        h_flex()
            .min_w_0()
            .child(gpui_kit::div().flex_1().min_w_0().child(row))
            .children(crate::favourites::view::star(this, item, cx))
    }))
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
            .map(|item| attach_row(item, busy || !list.can_change_references, tokens, cx)),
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

pub(super) fn button(id: impl Into<ElementId>, label: impl Into<SharedString>) -> IconButton {
    action_button(id, Intent::Quiet, None, label)
}
