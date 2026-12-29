//! Comments on the documents that the tests' service serves, as each kind of
//! server answers.

mod passages;
mod places;
mod races;
mod reading;
mod refusals;
mod writing;

use gpui_kit::{Entity, SharedString, TestAppContext, VisualTestContext, test::TestWindowExt as _};
use subspace_framework::dashboard::icon_button::IconButtonSize;

use super::{Slot, discussion::Discussion, pane::CommentsPane};
use crate::{
    Projects,
    documents::tests::{
        open_served,
        service::{Kind, Service, ServiceComments},
    },
    view::tests::{Page, settle, wide},
};

type Board = Entity<Projects>;

/// A service with comments on its document, to which `comments` adds.
fn serving(kind: Kind, comments: impl FnOnce(&mut ServiceComments)) -> Service {
    let service = Service::start(kind);
    let mut kept = ServiceComments::default();
    comments(&mut kept);
    service.record().comments = Some(kept);
    service
}

/// The service's document open in a wide window.
fn opened(cx: &mut TestAppContext) -> (Board, &mut VisualTestContext) {
    // Each service uses the same fixture IDs but has its own windows.
    cx.update(|cx| {
        if cx.try_global::<super::discussions::Shared>().is_some() {
            cx.remove_global::<super::discussions::Shared>();
        }
    });
    let (board, view) = wide(IconButtonSize::Small, Page::Overview, cx);
    open_served(&board, view);
    (board, view)
}

fn pane(board: &Board, view: &VisualTestContext) -> Entity<CommentsPane> {
    board.read_with(view, |board, _| {
        let tab = board.documents.open.active().unwrap();
        tab.comments.as_ref().unwrap().pane.clone()
    })
}

fn discussion(board: &Board, view: &VisualTestContext) -> Entity<Discussion> {
    pane(board, view).read_with(view, |pane, _| pane.discussion.clone())
}

fn has(id: impl Into<SharedString>, view: &mut VisualTestContext) -> bool {
    let id = id.into();
    view.update(|window, _| window.try_find(id).is_some())
}

/// Chooses Comments or Details in the inspector.
fn show_tab(index: usize, view: &mut VisualTestContext) {
    view.update(|window, cx| window.click(("workspace-inspector-tab", index), cx));
    settle(view);
}

/// Presses what the person would have to scroll to.
fn press(board: &Board, id: impl Into<SharedString>, view: &mut VisualTestContext) {
    let id = id.into();
    let scroll = pane(board, view).read_with(view, |pane, _| pane.scroll.clone());
    view.update(|window, _| {
        let target = window.find(id.clone()).bounds();
        let shown = scroll.bounds();
        if !shown.contains(&target.center()) {
            let mut offset = scroll.offset();
            offset.y -= target.center().y - shown.center().y;
            scroll.set_offset(offset);
        }
    });
    settle(view);
    view.update(|window, cx| window.click(id, cx));
    settle(view);
}

/// Types `text` in the form of `slot`, at the cursor: the start of the text an
/// edit form opens with.
fn write(board: &Board, slot: &Slot, text: &str, view: &mut VisualTestContext) {
    let pane = pane(board, view);
    view.update(|window, cx| pane.update(cx, |pane, cx| pane.write_in(slot, window, cx)));
    settle(view);
    view.simulate_input(text);
    settle(view);
}

/// Sends the form of `slot`, as its button does.
fn send(board: &Board, slot: &Slot, view: &mut VisualTestContext) {
    let discussion = discussion(board, view);
    view.update(|_, cx| discussion.update(cx, |discussion, cx| discussion.send(slot, cx)));
    settle(view);
}

/// What the form of `slot` holds, if it is there.
fn typed(board: &Board, slot: &Slot, view: &VisualTestContext) -> Option<String> {
    pane(board, view).read_with(view, |pane, cx| {
        let form = pane.forms.get(slot)?;
        Some(form.text(cx))
    })
}

fn refused(board: &Board, view: &VisualTestContext) -> Option<String> {
    discussion(board, view).read_with(view, |discussion, _| {
        discussion.refused.values().next().cloned()
    })
}

fn reload(board: &Board, view: &mut VisualTestContext) {
    // The test service serves documents only. A directory refresh needs a signed-in app.
    board.update(view, |board, cx| board.read_open_document(cx));
    settle(view);
}
