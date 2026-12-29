//! The star on a document, and the Favourites section of the navigator.

use std::{collections::HashMap, rc::Rc};

use gpui_kit::{
    AnyElement, App, AppContext as _, Context, EntityId, InteractiveElement as _, IntoElement,
    ParentElement as _, Render, StatefulInteractiveElement as _, Styled as _, WeakEntity, Window,
    div,
};
use subspace_api_client::documents::ProjectDocument;
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, icon_button},
    icon_button::IconButton,
    overflow_toolbar::OverflowUnit,
    row_menu::{GroupedMenu, MenuCommand, MenuGroup},
    workspace::{NavRow, Navigator, navigator_position},
};
use subspace_framework::lucide::IconName;

use super::{Change, To};
use crate::{Projects, navigation::Shown};

/// Puts the document in the person's favourites or takes it out; nothing where
/// there are none to keep.
pub(crate) fn star(
    this: &Projects,
    document: &ProjectDocument,
    cx: &Context<Projects>,
) -> Option<IconButton> {
    let on = this.favourites.has(&document.id)?;
    let star = star_button(on, document);
    let document = document.clone();
    Some(star.on_click(cx.listener(move |this, _, _, cx| {
        this.switch_favourite(document.clone(), cx);
    })))
}

fn star_button(on: bool, document: &ProjectDocument) -> IconButton {
    let icon = if on {
        IconName::StarFill
    } else {
        IconName::Star
    };
    icon_button(
        format!("favourite-star:{}", document.id),
        Intent::Quiet,
        icon,
        format!("Favourite {}", document.title),
    )
    .latched_glyph(on)
}

/// The Favourites section, before the projects. It is not there while it has
/// nothing in it.
pub(crate) fn section(
    this: &Projects,
    mut navigator: Navigator,
    cx: &Context<Projects>,
) -> Navigator {
    let list = this.favourites.shown().unwrap_or_default();
    if list.is_empty() {
        return navigator;
    }
    navigator = navigator.section("Favourites");
    let positions = (!navigator_position::top(cx) && list.len() > 1).then(|| {
        let ids = list.iter().enumerate().map(|(i, row)| (row.id.clone(), i));
        Rc::new(ids.collect::<HashMap<_, _>>())
    });
    for (at, document) in list.iter().enumerate() {
        let row = row(this, &list, at, cx);
        navigator = if let Some(positions) = &positions {
            navigator.child(dragged(document, at, positions.clone(), row, cx))
        } else {
            navigator.row(row)
        };
    }
    navigator
}

/// Whether the pane shows a favourite, whose row then stands for it in the
/// navigator.
pub(crate) fn on_show(this: &Projects) -> bool {
    match this.shown() {
        Shown::Document(open) => this.favourites.has(&open.row.id) == Some(true),
        _ => false,
    }
}

fn row(this: &Projects, list: &[ProjectDocument], at: usize, cx: &Context<Projects>) -> NavRow {
    let document = &list[at];
    let archived = document.archived_at.is_some();
    let open = matches!(this.shown(), Shown::Document(open) if open.row.id == document.id);
    let opened = document.clone();
    let row = NavRow::new(format!("favourite:{}", document.id), document.title.clone())
        .icon(IconName::FileText)
        .selected(open)
        .quiet(archived)
        .on_click(cx.listener(move |this, _, _, cx| {
            this.open_favourite(opened.clone(), cx);
        }));
    let commands = Commands {
        owner: cx.weak_entity(),
        scope: crate::requests::AccountScope::of(this),
        document: document.clone(),
        before: at.checked_sub(1).map(|at| list[at].id.clone()),
        after: list.get(at + 1).map(|row| row.id.clone()),
    };
    let row = row.menu(move |_, _| commands.menu());
    if archived { row.count("Archived") } else { row }
}

/// What the menu of a favourite does.
struct Commands {
    owner: WeakEntity<Projects>,
    scope: crate::requests::AccountScope,
    document: ProjectDocument,
    before: Option<String>,
    after: Option<String>,
}

impl Commands {
    fn menu(&self) -> GroupedMenu {
        let mut menu = GroupedMenu::new();
        if self.before.is_some() || self.after.is_some() {
            let up = self.before.clone().map(To::Before);
            let down = self.after.clone().map(To::After);
            menu.push(self.order(
                "Move up",
                IconName::ArrowUp,
                up,
                "It is the first favourite",
            ));
            menu.push(self.order(
                "Move down",
                IconName::ArrowDown,
                down,
                "It is the last favourite",
            ));
        }
        menu.push(self.command(
            "Remove from favourites",
            IconName::StarOff,
            Some(To::Nowhere),
        ));
        menu
    }

    fn order(
        &self,
        label: &'static str,
        icon: IconName,
        to: Option<To>,
        reason: &'static str,
    ) -> MenuCommand {
        let blocked = to.is_none();
        self.command(label, icon, to).disabled(blocked, reason)
    }

    fn command(&self, label: &'static str, icon: IconName, to: Option<To>) -> MenuCommand {
        let scope = self.scope;
        let (owner, document) = (self.owner.clone(), self.document.clone());
        MenuCommand::new(MenuGroup::Act, label, icon, move |_, cx| {
            if !scope.is_current() {
                return;
            }
            let Some(to) = to.clone() else {
                return;
            };
            let document = document.clone();
            _ = owner.update(cx, |this, cx| {
                this.change_favourites(Change { document, to }, cx);
            });
        })
    }
}

/// A favourite on its way to another place in the list.
#[derive(Clone)]
struct FavouriteDrag {
    owner: EntityId,
    scope: crate::requests::AccountScope,
    document: ProjectDocument,
}

impl Render for FavouriteDrag {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        div()
            .px_3()
            .py_2()
            .bg(tokens.pane)
            .border_1()
            .border_color(tokens.line)
            .text_color(tokens.fg)
            .child(self.document.title.clone())
    }
}

/// The row, which can be dragged onto the others. A line shows the side of it
/// that one dropped on it goes to.
fn dragged(
    document: &ProjectDocument,
    at: usize,
    positions: Rc<HashMap<String, usize>>,
    row: NavRow,
    cx: &Context<Projects>,
) -> AnyElement {
    let owner = cx.entity_id();
    let accent = Tokens::current(cx).accent;
    let from = move |drag: &FavouriteDrag| {
        let from = *positions.get(&drag.document.id)?;
        (drag.scope.is_current() && drag.owner == owner && from != at).then_some(from)
    };
    let target = document.id.clone();
    let over = from.clone();
    let drag = FavouriteDrag {
        owner,
        scope: crate::requests::AccountScope::now(),
        document: document.clone(),
    };
    div()
        .id(format!("favourite-drag:{}", document.id))
        .w_full()
        .child(row)
        .on_drag(drag, |drag, _, _, cx: &mut App| cx.new(|_| drag.clone()))
        .drag_over::<FavouriteDrag>(move |style, drag, _, _| match over(drag) {
            Some(from) if from > at => style.border_t_2().border_color(accent),
            Some(_) => style.border_b_2().border_color(accent),
            None => style,
        })
        .on_drop(cx.listener(move |this, drag: &FavouriteDrag, _, cx| {
            let to = match from(drag) {
                Some(from) if from > at => To::Before(target.clone()),
                Some(_) => To::After(target.clone()),
                None => return,
            };
            let document = drag.document.clone();
            this.change_favourites(Change { document, to }, cx);
        }))
        .into_any_element()
}

/// The star in the toolbar of the open document.
pub(crate) fn toolbar_unit(this: &Projects, cx: &Context<Projects>) -> Option<OverflowUnit> {
    let Shown::Document(open) = this.shown() else {
        return None;
    };
    let on = this.favourites.has(&open.row.id)?;
    let owner = cx.weak_entity();
    let scope = crate::requests::AccountScope::of(this);
    let document = open.row.clone();
    let (icon, label) = if on {
        (IconName::StarFill, "Remove from favourites")
    } else {
        (IconName::Star, "Add to favourites")
    };
    Some(OverflowUnit::icon_button(
        "document-favourite",
        icon,
        label,
        move |_, cx| {
            let document = document.clone();
            if scope.is_current() {
                _ = owner.update(cx, |this, cx| this.switch_favourite(document, cx));
            }
        },
    ))
}
