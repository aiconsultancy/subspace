use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, FontWeight, InteractiveElement as _, IntoElement, ParentElement as _,
    SharedString, StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, div, px,
};
use subspace_api_client::documents::{DocumentSummary, link_markdown, linked_markdown, previews};
use subspace_framework::core::text::safe_url;
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::rich::{RichText, rich_text_prepared};
use subspace_framework::dashboard::row_menu::MenuChat;
use subspace_framework::dashboard::workspace::{
    Pane, READING_WIDTH_PX, Toolbar, Workspace, text_edge,
};
use subspace_framework::dashboard::{Tokens, feedback};
use subspace_framework::lucide::IconName;

use super::Reader;
use crate::Issues;

pub(crate) fn markdown_with_tiles(
    id: String,
    source: &str,
    cx: &Context<Issues>,
) -> (RichText, Option<AnyElement>) {
    let (source, links) = linked_markdown(source);
    let owner = cx.weak_entity();
    let tiles = previews::row(&id, links, move |link, _, cx| {
        _ = owner.update(cx, |this, cx| this.follow_document_url(&link.url(), cx));
    });
    (rich(id, source, cx), tiles)
}

/// Markdown that follows document links and refuses unsafe and search links.
fn rich(id: String, source: impl Into<SharedString>, cx: &Context<Issues>) -> RichText {
    let owner = cx.weak_entity();
    rich_text_prepared(id, source, move |url, _, cx| {
        owner
            .update(cx, |this, cx| this.follow_document_url(url, cx))
            .unwrap_or(false)
            || refused(url)
    })
}

/// Markdown for an evidence note, which also opens tracker links in place:
/// the issue page shows it, so no reader covers the issue that opens.
pub(crate) fn issue_markdown(
    id: String,
    source: impl Into<SharedString>,
    cx: &Context<Issues>,
) -> RichText {
    let owner = cx.weak_entity();
    rich_text_prepared(id, source, move |url, _, cx| {
        owner
            .update(cx, |this, cx| {
                this.follow_document_url(url, cx) || this.open_issue_link(url, cx)
            })
            .unwrap_or(false)
            || refused(url)
    })
}

fn refused(url: &str) -> bool {
    safe_url(url).is_none() || url.starts_with("subspace-search:")
}

pub(crate) fn section(
    issues: &Issues,
    tokens: &Tokens,
    cx: &mut Context<Issues>,
) -> Option<AnyElement> {
    let docs = &issues.issue_view.documents;
    if !docs.has_rows()
        && matches!(
            docs.error,
            None | Some(subspace_api_client::Error::NotFound)
        )
    {
        return None;
    }
    let mut body = v_flex().gap_1().min_w_0();
    if let Some(error) = &docs.error {
        body = body.child(feedback::empty_line(
            tokens,
            "issue-documents-error",
            error.to_string(),
        ));
    }
    body = body.children(docs.rows.iter().map(|document| row(document, tokens, cx)));
    if docs.error.is_some() || docs.next.is_some() {
        let more = docs.next.is_some();
        let label = if docs.error.is_some() {
            "Retry"
        } else {
            "Load more"
        };
        body = body.child(
            action_button("issue-documents-more", Intent::Quiet, None, label)
                .on_click(cx.listener(move |this, _, _, cx| this.read_issue_documents(more, cx))),
        );
    }
    Some(
        div()
            .id("issue-documents")
            .test_support()
            .child(
                crate::view::issue::panel::section("Documents", IconName::FileText, false, tokens)
                    .child(body),
            )
            .into_any_element(),
    )
}

fn row(document: &DocumentSummary, tokens: &Tokens, cx: &Context<Issues>) -> impl IntoElement {
    let item = document.clone();
    let label = document.reference.as_ref().map_or_else(
        || document.title.clone(),
        |reference| format!("{reference} · {}", document.title),
    );
    let revision = format!("Revision {}", document.revision);
    h_flex()
        .min_w_0()
        .gap_2()
        .child(
            action_button(
                format!("issue-document:{}", document.id),
                Intent::Quiet,
                Some(IconName::FileText),
                label,
            )
            .on_click(cx.listener(move |this, _, _, cx| this.open_issue_document(&item, cx))),
        )
        .child(
            div()
                .text_color(tokens.muted)
                .text_size(tokens.secondary_size())
                .child(revision),
        )
        .when(document.archived, |row| {
            row.child(div().text_color(tokens.muted).child("Archived"))
        })
}

pub(crate) fn reader(reader: &Reader, tokens: &Tokens, cx: &mut Context<Issues>) -> AnyElement {
    let back = action_button(
        "document-back",
        Intent::Quiet,
        Some(IconName::ArrowLeft),
        "Back",
    )
    .on_click(cx.listener(|this, _, _, cx| this.close_document(cx)));
    let body = v_flex()
        .id("document-reader")
        .test_support()
        .size_full()
        .overflow_y_scroll()
        .px(text_edge(tokens))
        .py_4()
        .child(
            div()
                .w_full()
                .max_w(px(READING_WIDTH_PX))
                .mx_auto()
                .child(reader_content(reader, tokens, cx)),
        );
    Workspace::new("document-workspace")
        .pane(
            Pane::new("document-pane")
                .toolbar(Toolbar::new("document-toolbar").strip().leading(back))
                .child(body),
        )
        .into_any_element()
}

fn document_markdown(
    content: &str,
    images: &[subspace_api_client::model::IssueMedia],
    cx: &Context<Issues>,
) -> RichText {
    let media: Vec<_> = images
        .iter()
        .map(|image| {
            subspace_issues_core::markdown::Media::new(
                &image.media_id,
                &image.file_name,
                &image.content_type,
                image.size_bytes.max(0) as u64,
            )
        })
        .collect();
    let source = subspace_issues_core::markdown::prepare_markdown(
        content,
        &subspace_issues_core::markdown::Options::new(&media, &[]),
    );
    let body = rich("document-content".into(), link_markdown(&source), cx).chat(MenuChat::Off);
    crate::media::plugin::document(body, &cx.weak_entity())
}

fn reader_content(reader: &Reader, tokens: &Tokens, cx: &Context<Issues>) -> AnyElement {
    match &reader.content {
        Some(Ok(read)) => {
            let document = &read.document;
            let screenshots = read.screenshots.as_deref().unwrap_or_default();
            v_flex()
                .gap_3()
                .min_w_0()
                .child(
                    div()
                        .text_size(tokens.heading_font)
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(tokens.fg_strong)
                        .child(document.title.clone()),
                )
                .child(
                    div()
                        .text_color(tokens.muted)
                        .child(format!("Revision {}", document.revision)),
                )
                .children(
                    read.screenshots
                        .as_ref()
                        .err()
                        .map(|_| retry(reader, tokens, cx, "Couldn’t load screenshots")),
                )
                .child(document_markdown(&document.content, screenshots, cx))
                .into_any_element()
        }
        Some(Err(error)) => retry(reader, tokens, cx, &error.to_string()),
        None => {
            feedback::empty_line(tokens, "document-loading", "Loading document…").into_any_element()
        }
    }
}

fn retry(reader: &Reader, tokens: &Tokens, cx: &Context<Issues>, message: &str) -> AnyElement {
    let target = reader.target.clone();
    let origin = reader.origin.clone();
    v_flex()
        .gap_2()
        .child(feedback::empty_line(
            tokens,
            "document-error",
            message.to_owned(),
        ))
        .child(
            action_button("document-retry", Intent::Quiet, None, "Retry").on_click(cx.listener(
                move |this, _, _, cx| this.read_document(target.clone(), origin.clone(), cx),
            )),
        )
        .into_any_element()
}
