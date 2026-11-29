//! Settings for Subspace sign-in on a Headscale-connected fleet.
mod invite;
mod member_invite;
mod view;

use gpui_kit::component::select::{SearchableVec, SelectEvent, SelectItem, SelectState};
use gpui_kit::{
    AnyView, App, AppContext as _, Context, Entity, Global, PromptLevel, SharedString,
    Subscription, Window,
};
use subspace_api_client::issue_writes::{ChoiceSource, IssueSaveError};
use subspace_api_client::{Client, Error, pairing::Device, signed_in_generation};
use subspace_framework::{lucide::IconName, shell::SettingsExtension};
use uuid::Uuid;

pub(crate) fn registration() -> SettingsExtension {
    SettingsExtension::new("headscale", "Headscale", IconName::KeyRound, retained_page)
}

/// Preserve an in-flight or uncertain invite across closing and reopening Settings.
struct RetainedPage {
    account: Option<u64>,
    view: Entity<Page>,
}
impl Global for RetainedPage {}

fn retained_page(window: &mut Window, cx: &mut App) -> AnyView {
    let account = signed_in_generation();
    if let Some(page) = cx
        .try_global::<RetainedPage>()
        .filter(|page| page.account == account)
    {
        let view = page.view.clone();
        view.update(cx, |page, cx| page.reopen(window, cx));
        return view.into();
    }
    let view = cx.new(|cx| Page::new(window, cx));
    cx.set_global(RetainedPage {
        account,
        view: view.clone(),
    });
    view.into()
}

#[derive(Clone)]
struct Member {
    name: SharedString,
    id: Option<Uuid>,
}

impl SelectItem for Member {
    type Value = Option<Uuid>;
    fn title(&self) -> SharedString {
        self.name.clone()
    }
    fn value(&self) -> &Self::Value {
        &self.id
    }
}

struct Page {
    people: Entity<SelectState<SearchableVec<Member>>>,
    admin: bool,
    member_invites: bool,
    new_member: Option<member_invite::Draft>,
    invite_network: InviteNetwork,
    selected: Option<Uuid>,
    devices: Vec<Device>,
    loading: bool,
    working: bool,
    unavailable: bool,
    message: Option<String>,
    _selection: Subscription,
}

enum InviteNetwork {
    Unavailable,
    Separate,
    Managed(String),
}

impl Page {
    fn reopen(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.working || self.loading {
            return;
        }
        if self
            .new_member
            .as_ref()
            .is_some_and(|draft| !draft.uncertain)
        {
            self.new_member = None;
        }
        self.load_members(window, cx);
    }

    fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let people = cx.new(|cx| {
            SelectState::new(SearchableVec::new(Vec::new()), None, window, cx).searchable(true)
        });
        let selection =
            cx.subscribe_in(&people, window, |this: &mut Self, _, event, window, cx| {
                if let SelectEvent::Confirm(Some(id)) = event
                    && *id != this.selected
                {
                    this.selected = *id;
                    this.devices.clear();
                    this.message = None;
                    this.load_devices(window, cx);
                }
            });
        let mut page = Self {
            people,
            admin: false,
            member_invites: false,
            new_member: None,
            invite_network: InviteNetwork::Unavailable,
            selected: None,
            devices: Vec::new(),
            loading: true,
            working: false,
            unavailable: false,
            message: None,
            _selection: selection,
        };
        page.load_members(window, cx);
        page
    }

    fn load_members(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.loading = true;
        self.invite_network = InviteNetwork::Unavailable;
        cx.notify();
        cx.spawn_in(window, async move |page, cx| {
            let result = cx
                .background_spawn(async move {
                    let api = Client::new()?;
                    let me = api.me()?;
                    let people = me.is_admin.then(|| member_choices(&api, &me.user_id));
                    let options = api.pairing_invite_options();
                    let member_invites = options
                        .as_ref()
                        .is_ok_and(|opts| opts.member_invite_requests);
                    let invite_network = match options.map(|opts| opts.headscale_coordinator) {
                        Ok(Some(origin))
                            if crate::enrolment::coordinator().as_ref() == Some(&origin) =>
                        {
                            InviteNetwork::Managed(origin)
                        }
                        Ok(None) => InviteNetwork::Separate,
                        Ok(Some(_)) | Err(_) => InviteNetwork::Unavailable,
                    };
                    Ok::<_, Error>((people, invite_network, member_invites))
                })
                .await;
            _ = page.update_in(cx, |this, window, cx| {
                this.admin = false;
                this.member_invites = false;
                match result {
                    Ok((Some(Ok(choices)), invite_network, member_invites)) => {
                        this.invite_network = invite_network;
                        this.admin = true;
                        this.member_invites = member_invites;
                        let selected = this.selected;
                        this.people.update(cx, |state, cx| {
                            state.set_items(SearchableVec::new(choices), window, cx);
                            state.set_selected_value(&selected, window, cx);
                        });
                    }
                    Ok((Some(Err(_)), invite_network, _)) => {
                        this.invite_network = invite_network;
                        this.message
                            .get_or_insert_with(|| "Could not load fleet members.".into());
                    }
                    Ok((None, invite_network, _)) => {
                        this.invite_network = invite_network;
                    }
                    Err(error) => {
                        this.message.get_or_insert_with(|| error_message(error));
                    }
                }
                if !this.admin {
                    this.selected = None;
                    this.devices.clear();
                }
                this.load_devices(window, cx);
            });
        })
        .detach();
    }

    fn load_devices(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.loading = true;
        let selected = self.selected;
        cx.notify();
        cx.spawn_in(window, async move |page, cx| {
            let result = cx
                .background_spawn(async move { Client::new()?.paired_devices(selected) })
                .await;
            _ = page.update_in(cx, |this, _, cx| {
                if this.selected != selected {
                    return;
                }
                this.loading = false;
                this.unavailable = result
                    .as_ref()
                    .is_err_and(|error| *error == Error::NotFound)
                    && selected.is_none();
                match result {
                    Ok(devices) => this.devices = devices,
                    Err(error) => {
                        this.devices.clear();
                        this.message.get_or_insert_with(|| error_message(error));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn confirm_removal(&mut self, id: Uuid, window: &mut Window, cx: &mut Context<Self>) {
        let Some(device) = self
            .devices
            .iter()
            .find(|device| device.id == id && device.revoked_at.is_none() && !device.current)
        else {
            return;
        };
        let label = device.label.as_deref().unwrap_or("Unnamed device");
        let title = format!("Revoke sign-in for {label}?");
        let detail = if device.headscale.is_some() {
            "This revokes sign-in, removes the device from Headscale and withdraws invites and devices issued through it."
        } else {
            "This revokes sign-in and withdraws invites and devices issued through it. Remove its node from Headscale separately to end network access."
        };
        let dialog = window.prompt(
            PromptLevel::Warning,
            &title,
            Some(detail),
            &["Revoke sign-in", "Cancel"],
            cx,
        );
        self.working = true;
        self.message = None;
        let target = self.selected;
        cx.notify();
        cx.spawn_in(window, async move |page, cx| {
            let outcome = if dialog.await == Ok(0) {
                Some(
                    cx.background_spawn(
                        async move { Client::new()?.revoke_paired_device(target, id) },
                    )
                    .await,
                )
            } else {
                None
            };
            _ = page.update_in(cx, |this, window, cx| {
                this.working = false;
                if let Some(result) = outcome {
                    this.message = Some(match result {
                        Ok(()) => "Subspace sign-in revoked.".into(),
                        Err(error) => error_message(error),
                    });
                    this.load_devices(window, cx);
                } else {
                    cx.notify();
                }
            });
        })
        .detach();
    }
}

fn member_choices(api: &Client, current: &str) -> Result<Vec<Member>, IssueSaveError> {
    let mut rows: Vec<_> = api
        .issue_choices(&ChoiceSource::Assignees)?
        .into_iter()
        .filter_map(|choice| {
            let id = choice.human_id()?;
            let name = choice.username().map_or_else(
                || choice.name().to_owned(),
                |username| format!("{} (@{username})", choice.name()),
            );
            (id != current).then_some(Member {
                name: name.into(),
                id: Some(Uuid::parse_str(id).ok()?),
            })
        })
        .collect();
    rows.sort_by(|left, right| left.name.cmp(&right.name));
    rows.insert(
        0,
        Member {
            name: "Your devices".into(),
            id: None,
        },
    );
    Ok(rows)
}

fn error_message(error: Error) -> String {
    match error {
        Error::SignInNeeded => {
            "The fleet refused this device's sign-in. Ask your fleet administrator for help.".into()
        }
        Error::Forbidden => "You do not have permission to manage these devices.".into(),
        Error::NotFound => "Device management is unavailable on this fleet.".into(),
        _ => error.to_string(),
    }
}
