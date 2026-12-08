//! Keep invite work and feedback available across Settings windows.
use super::{InviteNetwork, Member, Page};
use gpui_kit::{
    AnyView, AnyWindowHandle, App, AppContext, Context, Entity, Global, IntoElement, Render,
    WeakEntity, Window,
};
use subspace_api_client::{Error, issue_writes::IssueSaveError, signed_in_generation};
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
        && (page.read(cx).has_pending_member_invite() || page.read(cx).keep_browser_invite())
    {
        if page.read(cx).window != window.window_handle() {
            page.update(cx, |page, cx| {
                page.attach_window(window, cx);
                if !page.working {
                    page.load_members(cx);
                }
            });
        }
        return settings_view(page.clone(), cx);
    }
    let message = previous.and_then(|page| page.read(cx).member_invite_message());
    let view = cx.new(|cx| Page::new(window, message, cx));
    cx.set_global(RetainedPage {
        account,
        view: view.clone(),
    });
    settings_view(view, cx)
}

/// The page as one Settings window shows it. The page outlives Settings, so
/// Pair a phone or tablet closes when this view goes with its Settings.
pub(super) struct SettingsView(pub(super) Entity<Page>);

impl Render for SettingsView {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        self.0.clone()
    }
}

fn settings_view(page: Entity<Page>, cx: &mut App) -> AnyView {
    cx.new(|cx: &mut Context<SettingsView>| {
        cx.on_release(|_, cx| super::phone_flow::close(cx)).detach();
        SettingsView(page)
    })
    .into()
}

#[derive(Clone)]
pub(super) enum Message {
    Device(String),
    Browser(String),
    MemberInvite {
        text: String,
        recovery: Option<Uuid>,
    },
}

impl Message {
    pub(super) fn text(&self) -> &str {
        match self {
            Self::Device(text) | Self::Browser(text) | Self::MemberInvite { text, .. } => text,
        }
    }

    pub(super) fn recovery_member(&self) -> Option<Uuid> {
        match self {
            Self::MemberInvite { recovery, .. } => *recovery,
            Self::Device(_) | Self::Browser(_) => None,
        }
    }
}

pub(super) struct InviteOptions {
    pub(super) people: Option<Result<Vec<Member>, IssueSaveError>>,
    pub(super) network: InviteNetwork,
    pub(super) member_invites: bool,
    pub(super) browser_url: Option<url::Url>,
}

impl Page {
    pub(super) fn apply_invite_options(
        &mut self,
        result: Result<InviteOptions, Error>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.admin = false;
        self.member_invites = false;
        match result {
            Ok(options) => {
                self.invite_network = options.network;
                self.browser_url = options.browser_url;
                match options.people {
                    Some(Ok(choices)) => {
                        self.admin = true;
                        self.member_invites = options.member_invites;
                        self.set_member_choices(choices, window, cx);
                    }
                    Some(Err(_)) => {
                        self.message.get_or_insert_with(|| {
                            Message::Device("Could not load fleet members.".into())
                        });
                    }
                    None => {}
                }
            }
            Err(error) => {
                self.message
                    .get_or_insert_with(|| Message::Device(error_message(error)));
            }
        }
    }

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

/// A device-management error as the Settings page words it.
pub(super) fn error_message(error: Error) -> String {
    match error {
        Error::SignInNeeded => {
            "The fleet refused this device's sign-in. Ask your fleet administrator for help.".into()
        }
        Error::Forbidden => "You do not have permission to manage these devices.".into(),
        Error::NotFound => "Device management is unavailable on this fleet.".into(),
        _ => error.to_string(),
    }
}
