use super::{Documents, Projects, view::button};
use gpui_kit::component::{Disableable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{AnyElement, Context, IntoElement, ParentElement as _, Styled as _, div};
use subspace_api_client::documents::{DocumentLink, ProjectIssueDocument, supports_references};
use subspace_framework::{
    contracts::issues::CurrentScope,
    dashboard::{
        BoardNavigation, Dashboard, DashboardEvent, Toast, Tokens,
        action::{Intent, action_button},
        contracts::{self, MessageKey},
    },
};

pub(super) fn toolbar(docs: &Documents, cx: &Context<Projects>) -> AnyElement {
    h_flex()
        .gap_2()
        .when(!docs.choosing && supports_references(), |bar| {
            bar.child(
                button(
                    "document-source",
                    if docs.issues {
                        "Show project documents"
                    } else {
                        "Show issue documents"
                    },
                )
                .disabled(docs.busy())
                .on_click(cx.listener(|board, _, _, cx| {
                    board.documents.issues = !board.documents.issues;
                    board.documents.matches = None;
                    board.documents.list = None;
                    board.show_documents(cx);
                })),
            )
        })
        .child(search(docs, cx))
        .into_any_element()
}

fn search(docs: &Documents, cx: &Context<Projects>) -> AnyElement {
    use gpui_kit::Focusable as _;
    use subspace_framework::dashboard::fields::{self, InputRole};
    let Some(input) = &docs.search else {
        return button(
            "project-documents-find",
            if docs.issues {
                "Search issue documents"
            } else {
                "Search titles"
            },
        )
        .disabled(docs.busy())
        .on_click(cx.listener(|board, _, window, cx| {
            let field = crate::editor::input("", "Search documents", window, cx);
            field.read(cx).focus_handle(cx).focus(window, cx);
            board.documents.search = Some(field);
            cx.notify();
        }))
        .into_any_element();
    };
    h_flex()
        .gap_2()
        .child(fields::input(input, InputRole::Search, "Search documents").disabled(docs.busy()))
        .child(
            button("project-documents-search", "Search")
                .disabled(docs.busy())
                .on_click(cx.listener(|board, _, _, cx| {
                    let Some(input) = &board.documents.search else {
                        return;
                    };
                    let title = input.read(cx).value().trim().to_owned();
                    search_titles(board, title, cx);
                })),
        )
        .child(
            button("project-documents-clear", "Clear")
                .disabled(docs.busy())
                .on_click(cx.listener(|board, _, _, cx| {
                    board.documents.search = None;
                    search_titles(board, String::new(), cx);
                })),
        )
        .into_any_element()
}

fn search_titles(board: &mut Projects, title: String, cx: &mut Context<Projects>) {
    const MAX_QUERY_UNITS: usize = 200;
    if title.encode_utf16().count() > MAX_QUERY_UNITS {
        board.documents.error = Some("Use up to 200 characters for a document search.".into());
        cx.notify();
        return;
    }
    board.documents.title = title;
    board.documents.list = None;
    board.documents.candidates = None;
    board.documents.matches = None;
    if board.documents.choosing {
        board.read_documents(true, false, cx);
    } else {
        board.show_documents(cx);
    }
    cx.notify();
}

fn open_catalogue_entry(board: &Projects, link: &DocumentLink, cx: &mut Context<Projects>) {
    let Some(origin) = board.catalogue_place() else {
        return;
    };
    if contracts::request(Projects::ID, &CurrentScope, cx)
        .ok()
        .flatten()
        .is_some()
    {
        cx.emit(DashboardEvent::Navigate(BoardNavigation {
            responder: MessageKey::request::<CurrentScope>(),
            url: link.url().into(),
            origin: Some(origin),
        }));
    } else {
        cx.emit(DashboardEvent::Toast(Toast::info(
            "Enable Issues and sign in to open this document.",
        )));
    }
}

pub(super) fn results(docs: &Documents, tokens: &Tokens, cx: &Context<Projects>) -> AnyElement {
    let page = v_flex().items_start().gap_2().child(
        button("reload-issue-documents", "Reload issue documents")
            .disabled(docs.busy())
            .on_click(cx.listener(|board, _, _, cx| board.read_catalogue(false, cx))),
    );
    let Some(list) = &docs.matches else {
        return page.into_any_element();
    };
    page.when(list.items.is_empty(), |page| {
        page.child(
            div()
                .text_color(tokens.muted)
                .child("No matching issue documents"),
        )
    })
    .children(
        list.items
            .iter()
            .map(|item| row(item, docs.busy(), tokens, cx)),
    )
    .when(list.next_cursor.is_some(), |page| {
        page.child(
            button("more-issue-documents", "Load more")
                .disabled(docs.busy())
                .on_click(cx.listener(|board, _, _, cx| board.read_catalogue(true, cx))),
        )
    })
    .into_any_element()
}

fn row(
    item: &ProjectIssueDocument,
    busy: bool,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> AnyElement {
    let link = revision_link(item);
    let issue = item.issue_reference.clone();
    let meta = format!(
        "{} · {}{}",
        link.label(),
        item.kind,
        if item.archived_at.is_some() {
            " · Archived"
        } else {
            ""
        }
    );
    v_flex()
        .items_start()
        .gap_1()
        .child(
            action_button(
                format!("catalogue-{}", item.reference),
                Intent::Quiet,
                None,
                item.title.clone(),
            )
            .disabled(busy)
            .on_click(cx.listener(move |board, _, _, cx| open_catalogue_entry(board, &link, cx))),
        )
        .child(
            h_flex()
                .gap_2()
                .child(div().text_color(tokens.muted).child(meta))
                .child(
                    action_button(
                        format!("catalogue-source-{}", item.reference),
                        Intent::Quiet,
                        None,
                        issue.clone(),
                    )
                    .disabled(busy)
                    .on_click(
                        cx.listener(move |board, _, _, cx| board.open_linked_issue(&issue, cx)),
                    ),
                ),
        )
        .into_any_element()
}

fn revision_link(item: &ProjectIssueDocument) -> DocumentLink {
    DocumentLink {
        identifier: item.reference.clone(),
        revision: Some(item.revision),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn issue_link_pins_the_listed_revision_and_keeps_the_issue_separate() {
        let item: ProjectIssueDocument = serde_json::from_value(serde_json::json!({
            "reference":"SUB-DOC-8", "issueReference":"SUB-17", "title":"Release guide",
            "type":"spec", "revision":4, "archivedAt":null
        }))
        .unwrap();
        let link = revision_link(&item);
        assert_eq!(link.url(), "subspace-document:SUB-DOC-8/4");
        assert_eq!(DocumentLink::from_url(&link.url()), Some(link));
        assert_eq!(item.issue_reference, "SUB-17");
    }
}
