//! Keep invite work and feedback available across Settings windows.
use super::Page;
use gpui_kit::{
    AnyView, AnyWindowHandle, App, AppContext, Context, Entity, Global, WeakEntity, Window,
};
use subspace_api_client::signed_in_generation;
use uuid::Uuid;

/// Preserve an outstanding invite or its result for the current sign-in.
struct RetainedPage {
    account: Option<u64>,
    view: Entity<Page>,
}
impl Global for RetainedPage {}

pub(super) fn retained_page(window: &mut Window, cx: &mut App) -> AnyView {
    let account = signed_in_generation();
    let previous = cx
        .try_global::<RetainedPage>()
        .filter(|page| page.account == account)
        .map(|page| page.view.clone());
    if let Some(page) = &previous
        && page.read(cx).has_pending_member_invite()
    {
        if page.read(cx).window != window.window_handle() {
            page.update(cx, |page, cx| {
                page.attach_window(window, cx);
                if !page.working {
                    page.load_members(cx);
                }
            });
        }
        return page.clone().into();
    }
    let message = previous.and_then(|page| page.read(cx).member_invite_message());
    let view = cx.new(|cx| Page::new(window, message, cx));
    cx.set_global(RetainedPage {
        account,
        view: view.clone(),
    });
    view.into()
}

#[derive(Clone)]
pub(super) enum Message {
    Device(String),
    MemberInvite {
        text: String,
        recovery: Option<Uuid>,
    },
}

impl Message {
    pub(super) fn text(&self) -> &str {
        match self {
            Self::Device(text) | Self::MemberInvite { text, .. } => text,
        }
    }

    pub(super) fn recovery_member(&self) -> Option<Uuid> {
        match self {
            Self::MemberInvite { recovery, .. } => *recovery,
            Self::Device(_) => None,
        }
    }
}

impl Page {
    fn has_pending_member_invite(&self) -> bool {
        self.new_member
            .as_ref()
            .is_some_and(|draft| draft.in_flight || draft.uncertain)
    }

    fn member_invite_message(&self) -> Option<Message> {
        self.message
            .as_ref()
            .filter(|message| matches!(message, Message::MemberInvite { .. }))
            .cloned()
    }

    fn attach_window(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.window = window.window_handle();
        self.selection = Self::subscribe_selection(&self.people, window, cx);
    }
}

/// A Settings extension can receive data before it has rendered in this window.
pub(super) fn update_page(
    page: &WeakEntity<Page>,
    handle: AnyWindowHandle,
    cx: &mut impl AppContext,
    update: impl FnOnce(&mut Page, &mut Window, &mut Context<Page>),
) {
    _ = handle.update(cx, |_, window, cx| {
        _ = page.update(cx, |page, cx| {
            if page.window == handle {
                update(page, window, cx);
            }
        });
    });
}
