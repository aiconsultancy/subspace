//! Settings for Subspace sign-in on a Headscale-connected fleet.
//!
//! Every invite for the signed-in person, whether for a phone, a
//! workstation, a sign-in or a browser, is requested in one slot per
//! account (`self_invites`), held by the app's phone pairing coordinator
//! (`phone_flow`), because the API revokes a person's earlier pending
//! invites when it issues one.
mod browser;
mod invite;
mod lifecycle;
mod member_invite;
mod phone;
mod phone_api;
mod phone_flow;
mod phone_view;
mod self_invites;
mod view;

use gpui_kit::component::select::{SearchableVec, SelectEvent, SelectItem, SelectState};
use gpui_kit::{
    AnyWindowHandle, AppContext as _, Context, Entity, PromptLevel, SharedString, Subscription,
    Window,
};
use lifecycle::{InviteOptions, Message, error_message, retained_page, update_page};
use subspace_api_client::issue_writes::{ChoiceSource, IssueSaveError};
use subspace_api_client::{Client, Error, pairing::Device, signed_in_generation};
use subspace_framework::{lucide::IconName, shell::SettingsExtension};
use uuid::Uuid;

pub(crate) fn registration() -> SettingsExtension {
    SettingsExtension::new("headscale", "Headscale", IconName::KeyRound, retained_page)
        .in_product_group("Subspace", crate::subspace_settings_connected)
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
    window: AnyWindowHandle,
    account: Option<u64>,
    people: Entity<SelectState<SearchableVec<Member>>>,
    admin: bool,
    member_invites: bool,
    new_member: Option<member_invite::Draft>,
    invite_network: InviteNetwork,
    browser_url: Option<url::Url>,
    browser_invite: browser::BrowserInvite,
    /// The app's one phone pairing, which this page renders.
    phone: Entity<phone_flow::PhonePairings>,
    _phone_events: [Subscription; 2],
    selected: Option<Uuid>,
    devices: Vec<Device>,
    loading: bool,
    working: bool,
    unavailable: bool,
    message: Option<Message>,
    selection: Subscription,
}

#[derive(Clone)]
enum InviteNetwork {
    Unavailable,
    Separate,
    Managed(String),
}

impl Page {
    fn new(window: &mut Window, message: Option<Message>, cx: &mut Context<Self>) -> Self {
        let people = cx.new(|cx| {
            SelectState::new(SearchableVec::new(Vec::new()), None, window, cx).searchable(true)
        });
        let selection = Self::subscribe_selection(&people, window, cx);
        let selected = message.as_ref().and_then(Message::recovery_member);
        let phone = phone_flow::coordinator(cx);
        let phone_events = [
            cx.observe(&phone, |_, _, cx| cx.notify()),
            cx.subscribe(&phone, |page: &mut Self, _, _: &phone_flow::Paired, cx| {
                if page.selected.is_none() {
                    page.load_devices(cx);
                }
            }),
        ];
        let mut page = Self {
            window: window.window_handle(),
            account: signed_in_generation(),
            people,
            admin: false,
            member_invites: false,
            new_member: None,
            invite_network: InviteNetwork::Unavailable,
            browser_url: None,
            browser_invite: browser::BrowserInvite::None,
            phone,
            _phone_events: phone_events,
            selected,
            devices: Vec::new(),
            loading: true,
            working: false,
            unavailable: false,
            message,
            selection,
        };
        page.load_members(cx);
        page
    }

    fn subscribe_selection(
        people: &Entity<SelectState<SearchableVec<Member>>>,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Subscription {
        cx.subscribe_in(people, window, |this: &mut Self, _, event, _, cx| {
            if let SelectEvent::Confirm(Some(id)) = event
                && *id != this.selected
            {
                this.selected = *id;
                this.devices.clear();
                this.message = None;
                this.load_devices(cx);
            }
        })
    }

    fn load_members(&mut self, cx: &mut Context<Self>) {
        self.loading = true;
        self.invite_network = InviteNetwork::Unavailable;
        cx.notify();
        let handle = self.window;
        cx.spawn(async move |page, cx| {
            let result = cx
                .background_spawn(async move {
                    let api = Client::new()?;
                    let me = api.me_afresh()?;
                    let people = me.is_admin.then(|| member_choices(&api, &me.user_id));
                    let options = api.pairing_invite_options();
                    let browser_url = options.as_ref().ok().and_then(|opts| {
                        browser::pairing_url(opts.browser_pairing_url.as_deref()?)
                    });
                    let member_invites = options
                        .as_ref()
                        .is_ok_and(|opts| opts.member_invite_requests);
                    let local_coordinator = crate::enrolment::coordinator();
                    let invite_network = match (
                        options.map(|opts| opts.headscale_coordinator),
                        local_coordinator,
                    ) {
                        (Ok(Some(remote)), Some(local)) if remote == local => {
                            InviteNetwork::Managed(remote)
                        }
                        (Ok(None), _) | (Ok(Some(_)), None) => InviteNetwork::Separate,
                        (Ok(Some(_)), Some(_)) | (Err(_), _) => InviteNetwork::Unavailable,
                    };
                    Ok::<_, Error>(InviteOptions {
                        people,
                        network: invite_network,
                        member_invites,
                        browser_url,
                    })
                })
                .await;
            update_page(&page, handle, cx, |this, window, cx| {
                this.apply_invite_options(result, window, cx);
                if !this.admin {
                    this.selected = None;
                    this.devices.clear();
                }
                this.load_devices(cx);
            });
        })
        .detach();
    }

    fn set_member_choices(
        &mut self,
        choices: Vec<Member>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.selected = self
            .selected
            .filter(|id| choices.iter().any(|choice| choice.id == Some(*id)));
        let selected = self.selected;
        self.people.update(cx, |state, cx| {
            state.set_items(SearchableVec::new(choices), window, cx);
            state.set_selected_value(&selected, window, cx);
        });
    }

    fn load_devices(&mut self, cx: &mut Context<Self>) {
        self.loading = true;
        let selected = self.selected;
        cx.notify();
        let handle = self.window;
        cx.spawn(async move |page, cx| {
            let result = cx
                .background_spawn(async move { Client::new()?.paired_devices(selected) })
                .await;
            update_page(&page, handle, cx, |this, _, cx| {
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
                        this.message
                            .get_or_insert_with(|| Message::Device(error_message(error)));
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
            _ = page.update_in(cx, |this, _, cx| {
                this.working = false;
                if let Some(result) = outcome {
                    this.message = Some(Message::Device(match result {
                        Ok(()) => "Subspace sign-in revoked.".into(),
                        Err(error) => error_message(error),
                    }));
                    this.load_devices(cx);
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
