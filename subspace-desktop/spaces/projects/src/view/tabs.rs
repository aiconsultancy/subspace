//! The pane's tab strip: the section on show, then each open document. The
//! strip never scrolls: titles are cut to the room each tab has, and the
//! documents that still do not fit are in a menu at its end.

use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{Context, IntoElement as _, Pixels, Rems, Styled as _, Window, px, rems};
use subspace_framework::dashboard::{
    icon_button::Metrics,
    tabs::{self, Tab, TabBar, TabSpec},
    truncated,
};
use subspace_framework::lucide::IconName;

use crate::{
    ProjectSection, Projects,
    documents::OpenDocument,
    menus,
    navigation::{Destination::Page, Shown},
};

/// Widths in rems, as the strip's text is.
///
/// The room the section's tab keeps, which holds the longest section name.
const SECTION_ROOM: f32 = 10.5;
/// The narrowest a document's tab gets before the menu takes documents over,
/// and the widest it grows.
const LEAST_TAB: f32 = 8.;
const WIDEST_TAB: f32 = 18.;
/// What a document's tab holds beside its title: its padding, glyph and Close.
const TAB_CHROME: f32 = 4.75;

pub(super) fn render(this: &Projects, window: &Window, cx: &mut Context<Projects>) -> TabBar {
    let documents: Vec<_> = this.documents.open.iter().collect();
    let active = match this.shown() {
        Shown::Document(shown) => documents
            .iter()
            .position(|document| document.row.id == shown.row.id),
        Shown::Section(_) | Shown::Milestone(_) => None,
    };
    let menu = Metrics::current(cx).overflow_width().0;
    let room = document_room(this.pane_width(cx), window.rem_size());
    let strip = Strip::fit(documents.len(), active, room, menu);
    let (held_before, rest) = documents.split_at(strip.first);
    let (shown, held_after) = rest.split_at(strip.count);
    let held = [held_before, held_after].concat();
    tabs::pane_tab_bar("projects-open-tabs")
        .selected_index(active.map_or(0, |index| index - strip.first + 1))
        .child(section_tab(this, cx))
        .children(
            shown
                .iter()
                .map(|document| document_tab(this, document, strip.title_width(), cx)),
        )
        .when(!held.is_empty(), |bar| {
            bar.suffix(menus::more_documents_button(this, &held, cx))
        })
}

/// The room a pane `width` wide leaves the documents beside the section's tab.
fn document_room(width: f32, rem: Pixels) -> f32 {
    px(width) / rem - SECTION_ROOM
}

/// The first tab: the Space itself while no project is open.
fn section_tab(this: &Projects, cx: &Context<Projects>) -> Tab {
    match first_section(this) {
        None => tabs::tab(TabSpec::new("Projects", IconName::Folder)),
        Some(section) => {
            tabs::tab(TabSpec::new(section.label(), section.icon()).disabled(this.editing_held()))
                .on_click(cx.listener(move |this, _, _, cx| this.show_page(Page(section), cx)))
        }
    }
}

/// The open project's section that shows, or that the open document covers.
fn first_section(this: &Projects) -> Option<ProjectSection> {
    this.selected.as_ref().map(|_| match this.shown() {
        Shown::Document(_) => this.section,
        Shown::Milestone(_) | Shown::Section(_) => this.shown_section(),
    })
}

fn document_tab(
    this: &Projects,
    document: &OpenDocument,
    title_width: Rems,
    cx: &Context<Projects>,
) -> Tab {
    let id = document.row.id.clone();
    let title = document.title().to_owned();
    let label =
        truncated::text(format!("project-tab-title:{id}"), title.clone()).max_w(title_width);
    let close = id.clone();
    tabs::tab(
        TabSpec::new(title, IconName::FileText)
            .content(label.into_any_element())
            .disabled(this.editing_held()),
    )
    .on_click(cx.listener(move |this, _, _, cx| this.show_document(&id, cx)))
    .on_close(cx.listener(move |this, _, _, cx| this.close_document(&close, cx)))
}

/// The run of open documents that have a tab, and the width of each tab.
#[derive(Debug, PartialEq)]
struct Strip {
    first: usize,
    count: usize,
    width: f32,
}

impl Strip {
    /// Tabs for `documents` documents in `room`: all of them, or as many as
    /// keep their least width beside a `menu` that wide, one of them the
    /// `active` one.
    fn fit(documents: usize, active: Option<usize>, room: f32, menu: f32) -> Self {
        let all_fit = documents <= 1 || room / documents as f32 >= LEAST_TAB;
        let (count, room) = if all_fit {
            (documents, room)
        } else {
            let room = room - menu;
            let count = ((room / LEAST_TAB) as usize).clamp(1, documents - 1);
            (count, room)
        };
        Self {
            first: active.map_or(0, |active| (active + 1).saturating_sub(count)),
            count,
            width: (room / count.max(1) as f32).min(WIDEST_TAB),
        }
    }

    /// The most of a title that each tab shows.
    fn title_width(&self) -> Rems {
        rems(self.width - TAB_CHROME)
    }
}

#[cfg(test)]
mod tests {
    use super::{LEAST_TAB, Strip, WIDEST_TAB};

    const MENU: f32 = 2.;

    #[test]
    fn documents_share_the_room_up_to_the_widest_tab() {
        let one = Strip::fit(1, Some(0), 60., MENU);
        assert_eq!((one.first, one.count, one.width), (0, 1, WIDEST_TAB));
        let four = Strip::fit(4, None, 60., MENU);
        assert_eq!((four.first, four.count, four.width), (0, 4, 15.));
    }

    #[test]
    fn documents_without_room_go_to_the_menu_but_never_the_open_one() {
        let room = LEAST_TAB * 2. + MENU;
        for (active, first) in [(None, 0), (Some(1), 0), (Some(2), 1), (Some(4), 3)] {
            let strip = Strip::fit(5, active, room, MENU);
            assert_eq!((strip.first, strip.count), (first, 2), "{active:?}");
            assert_eq!(strip.width, LEAST_TAB);
        }
    }

    #[test]
    fn the_narrowest_strip_still_shows_one_document() {
        let two = Strip::fit(2, Some(1), LEAST_TAB, MENU);
        assert_eq!((two.first, two.count), (1, 1));
        assert!(two.width < LEAST_TAB, "the menu takes its room from it");
        assert_eq!(Strip::fit(0, None, LEAST_TAB, MENU).count, 0);
    }
}
