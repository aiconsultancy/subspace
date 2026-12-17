//! A local index of open message and reply editors. Read previews only when
//! the picker opens. The menu holds no editor, file or second copy of a draft.

use gpui_kit::component::menu::PopupMenuItem;
use gpui_kit::{
    AnyElement, App, Context, Entity, IntoElement, ParentElement as _, Styled as _, Window, div,
};
use subspace_framework::dashboard::action::menu_button;
use subspace_framework::dashboard::menu::{Menu, MenuAnchors, MenuContents, MenuEvent};
use subspace_framework::dashboard::overflow_toolbar::{OverflowUnit, PopupEntry};
use subspace_framework::dashboard::panel::IconName;
use subspace_framework::dashboard::{PaletteCommand, Tokens, workspace};

use crate::{Irc, dock, thread};

const ID: &str = "irc-drafts-nav";
mod entries;

use entries::{editors, items};

#[derive(Default)]
pub(crate) struct Picker {
    pub(crate) anchors: MenuAnchors,
    pub(crate) menu: Option<Entity<Menu>>,
}

impl Picker {
    pub(crate) fn dismiss(&mut self, window: &mut Window, cx: &mut App) {
        self.anchors.dismiss(window, cx);
        self.menu = None;
    }
}

pub(super) fn nav(board: &Irc, cx: &mut Context<Irc>) -> impl IntoElement + use<> {
    div()
        .px(workspace::text_edge(&Tokens::current(cx)))
        .py_1()
        .child(button(board, cx))
}

fn button(board: &Irc, cx: &mut Context<Irc>) -> AnyElement {
    let count = editors(board, cx).count();
    let label = if count == 0 {
        "Drafts".to_owned()
    } else {
        format!("Drafts · {count}")
    };
    let button = menu_button(ID, IconName::Pencil, label, false)
        .on_click(cx.listener(|board, _, window, cx| open(board, window, cx)));
    board.drafts.anchors.trigger(ID, button, cx)
}

pub(super) fn unit(board: &Irc) -> OverflowUnit {
    let owner = board.me.clone();
    let opener = owner.clone();
    let entry = PopupEntry::new(move || {
        let opener = opener.clone();
        PopupMenuItem::new("Drafts…")
            .icon(IconName::Pencil)
            .on_click(move |_, window, cx| {
                _ = opener.update(cx, |board, cx| open(board, window, cx));
            })
    });
    OverflowUnit::inline(
        ID,
        OverflowUnit::UNMEASURED_WIDTH,
        move |_, cx| {
            owner
                .update(cx, |board, cx| button(board, cx))
                .unwrap_or_else(|_| div().into_any_element())
        },
        vec![entry],
    )
}

pub(crate) fn command(board: &Irc, cx: &App) -> Option<PaletteCommand> {
    let owner = board.me.clone();
    let available = board.dock.buffers_open() || !board.comms.active;
    (available && editors(board, cx).next().is_some()).then(move || {
        PaletteCommand::callback("Resume draft…", move |window, cx| {
            _ = owner.update(cx, |board, cx| open(board, window, cx));
        })
        .keywords("drafts replies channels")
    })
}

fn open(board: &mut Irc, window: &mut Window, cx: &mut Context<Irc>) {
    let options = items(board, cx);
    let empty = options.is_empty();
    let contents =
        MenuContents::new("Drafts", "Filter drafts", options.clone()).owner_filtered(true);
    let anchor = board.drafts.anchors.anchor(ID, cx);
    let Some(menu) = board.drafts.anchors.open(anchor, contents, window, cx) else {
        return;
    };
    if empty {
        menu.update(cx, |menu, cx| {
            menu.set_note(Some("No drafts in open conversations".into()), cx)
        });
    }
    cx.subscribe(&menu, move |board, menu, event: &MenuEvent, cx| {
        if board.drafts.menu.as_ref() != Some(&menu) {
            return;
        }
        if let MenuEvent::Query(query) = event {
            menu.update(cx, |menu, cx| {
                menu.set_options(entries::matching(&options, query), cx)
            });
            return;
        }
        board.drafts.menu = None;
        if let MenuEvent::Pick(id) = event {
            let input = id.clone();
            dock::with_window(board, cx, move |board, window, cx| {
                resume(board, &input, window, cx)
            });
        }
        cx.notify();
    })
    .detach();
    board.drafts.menu = Some(menu);
    cx.notify();
}

/// Recheck the retained input after the popup has restored focus. A closed
/// conversation, cleared draft or replaced hub must never reopen a destination.
fn resume(board: &mut Irc, input: &str, window: &mut Window, cx: &mut Context<Irc>) {
    let target = editors(board, cx)
        .find(|draft| draft.input.entity_id().as_u64().to_string() == input)
        .map(|draft| (draft.buffer.clone(), draft.root.map(str::to_owned)));
    let Some((buffer, root)) = target else { return };
    if board.comms.close() {
        board.find_revision = board.find_revision.wrapping_add(1);
        cx.notify();
    }
    dock::open(board, &buffer, dock::Where::Tab, window, cx);
    if let Some(root) = root {
        thread::reply(board, &buffer, root, window, cx);
    }
}
