//! The tree of the project's documents, and what is linked to it from
//! elsewhere.

use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, Div, InteractiveElement as _, IntoElement as _, ParentElement as _,
    Pixels, Role, Stateful, StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, div,
    px,
};
use subspace_api_client::documents::ProjectDocument;
use subspace_framework::dashboard::{
    SelectFirst, SelectLast, SelectNext, SelectPrevious, Tokens,
    action::{Intent, action_button, icon_button},
    anchored::{self, AnchoredContextMenuExt as _},
    feedback,
    icon_button::IconButton,
    reveal_focus, row_menu,
};
use subspace_framework::lucide::IconName;

use super::{Line, Placed, is_open, is_outside, menu::Commands};
use crate::{Projects, documents::row::open_button, view::section};

/// The width of a chevron, and of its place on a page that has none.
const CHEVRON_WIDTH: Pixels = px(20.);

pub(in crate::documents) fn render(
    this: &Projects,
    list: &[ProjectDocument],
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> AnyElement {
    let project = this.selected.as_deref().unwrap_or_default();
    let mut outside = list
        .iter()
        .filter(|document| is_outside(document, project))
        .peekable();
    let lines = this.documents.pages.lines(&this.open_pages);
    let empty = lines.is_empty() && outside.peek().is_none();
    let others = outside.peek().is_some().then(|| {
        let rows = v_flex()
            .gap_2()
            .children(outside.map(|document| outside_row(this, document, tokens, cx)));
        section("Other documents", rows.into_any_element(), tokens)
    });
    v_flex()
        .gap_4()
        .when(empty, |page| {
            page.child(feedback::empty_line(
                tokens,
                "project-documents-empty",
                "No documents linked yet",
            ))
        })
        .when(!lines.is_empty(), |page| {
            page.child(tree(this, lines, tokens, cx))
        })
        .children(others)
        .into_any_element()
}

/// The pages, each a stop for Tab. The list keys go from one to the next.
fn tree(this: &Projects, lines: Vec<Line>, tokens: &Tokens, cx: &Context<Projects>) -> AnyElement {
    v_flex()
        .id("project-pages")
        .test_support()
        .role(Role::Tree)
        .aria_label("Documents")
        .gap_1()
        .children(lines.iter().enumerate().map(|(at, line)| match line {
            Line::Page(page) => {
                let row = page_row(this, page, beside(&lines, at), tokens, cx);
                let scroll = &this.milestone_pages.documents_scroll;
                let key = format!("project-page:{}", page.page.id);
                reveal_focus::scope(key, scroll, row).into_any_element()
            }
            Line::Unread { level } => unread(this, *level, tokens, cx),
        }))
        .into_any_element()
}

/// The rows that the list keys go to from the one `at`: the page before it,
/// the one after it and the last.
fn beside(lines: &[Line], at: usize) -> [usize; 3] {
    let page = |line: &Line| matches!(line, Line::Page(_));
    let before = lines.iter().take(at).rposition(page);
    let after = lines.iter().skip(at + 1).position(page);
    let last = lines.iter().rposition(page);
    [
        before.unwrap_or(at),
        after.map_or(at, |beyond| at + 1 + beyond),
        last.unwrap_or(at),
    ]
}

/// The list keys, from a row and everything in it.
fn list_keys(
    row: Stateful<Div>,
    [before, after, last]: [usize; 3],
    cx: &Context<Projects>,
) -> Stateful<Div> {
    row.on_action(cx.listener(move |this, _: &SelectNext, window, cx| {
        this.focus_page(after, window, cx);
    }))
    .on_action(cx.listener(move |this, _: &SelectPrevious, window, cx| {
        this.focus_page(before, window, cx);
    }))
    .on_action(cx.listener(|this, _: &SelectFirst, window, cx| this.focus_page(0, window, cx)))
    .on_action(cx.listener(move |this, _: &SelectLast, window, cx| {
        this.focus_page(last, window, cx);
    }))
}

fn indent(level: usize, tokens: &Tokens) -> Pixels {
    let levels = u8::try_from(level.saturating_sub(1)).unwrap_or_default();
    tokens.indent * f32::from(levels)
}

fn page_row(
    this: &Projects,
    placed: &Placed,
    beside: [usize; 3],
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> AnyElement {
    let page = &placed.page;
    let open = (page.child_count > 0).then(|| is_open(page, &this.open_pages));
    let mut button = open_button("project-document", &page.clone().into(), tokens, cx);
    if let Some(focus) = this.documents.pages.focus.get(&page.id) {
        button = button.track_focus(focus);
    }
    let row = h_flex()
        .id(format!("project-page:{}", page.id))
        .role(Role::TreeItem)
        .aria_label(page.title.clone())
        .aria_level(placed.level)
        .when_some(open, |row, open| row.aria_expanded(open))
        .pl(indent(placed.level, tokens))
        .child(
            div()
                .flex_shrink_0()
                .w(CHEVRON_WIDTH)
                .children(open.map(|open| chevron(placed, open, cx))),
        );
    let row = list_keys(row, beside, cx);
    with_menu(
        row,
        button,
        &page.title,
        Commands::of_page(this, placed, cx),
    )
}

fn chevron(placed: &Placed, open: bool, cx: &Context<Projects>) -> IconButton {
    let page = &placed.page;
    let id = page.id.clone();
    let icon = if open {
        IconName::ChevronDown
    } else {
        IconName::ChevronRight
    };
    icon_button(
        format!("project-page-fold:{id}"),
        Intent::Quiet,
        icon,
        format!("Child pages of {}", page.title),
    )
    .compact()
    .focus_on_click()
    .on_click(cx.listener(move |this, _, _, cx| this.fold_page(&id, cx)))
}

/// What shows under an open page until its pages are read.
fn unread(this: &Projects, level: usize, tokens: &Tokens, cx: &Context<Projects>) -> AnyElement {
    let line = h_flex()
        .flex_wrap()
        .gap_2()
        .pl(indent(level, tokens) + CHEVRON_WIDTH);
    match &this.documents.pages.error {
        Some(error) => line
            .child(feedback::empty_line(
                tokens,
                "project-pages-error",
                format!("The child pages did not load. {error}"),
            ))
            .child(
                action_button("project-pages-retry", Intent::Quiet, None, "Try again")
                    .on_click(cx.listener(|this, _, _, cx| this.read_open_branches(cx))),
            ),
        None => line.child(feedback::loading_line(
            tokens,
            "project-pages-loading",
            "Loading the child pages…",
        )),
    }
    .into_any_element()
}

fn outside_row(
    this: &Projects,
    document: &ProjectDocument,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> AnyElement {
    let button = open_button("project-document", document, tokens, cx);
    let row = h_flex().id(format!("project-other:{}", document.id));
    let menu = Commands::of_archived(this, document, cx);
    with_menu(row, button, &document.title, menu)
}

/// The row's button and, at its end, the menu that a right-click opens too.
fn with_menu(
    row: Stateful<Div>,
    button: IconButton,
    title: &str,
    menu: Option<Commands>,
) -> AnyElement {
    let row = row
        .test_support()
        .w_full()
        .min_w_0()
        .gap_1()
        .child(div().flex_1().min_w_0().child(button));
    let Some(commands) = menu else {
        return row.into_any_element();
    };
    let more = icon_button(
        format!("document-actions:{}", commands.id()),
        Intent::Quiet,
        IconName::Ellipsis,
        format!("Actions for {title}"),
    );
    let dropdown = commands.clone();
    row.child(anchored::dropdown_menu(more, move |menu, window, cx| {
        row_menu::build(menu, dropdown.read(cx), window, cx)
    }))
    .anchored_context_menu(move |menu, window, cx| {
        row_menu::build(menu, commands.read(cx), window, cx)
    })
    .into_any_element()
}
