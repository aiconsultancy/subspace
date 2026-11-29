//! Settings for Subspace sign-in on a Headscale-connected fleet.
mod view;

use gpui_kit::component::select::{SearchableVec, SelectEvent, SelectItem, SelectState};
use gpui_kit::{AppContext as _, Context, Entity, PromptLevel, SharedString, Subscription, Window};
use std::{io::Write as _, path::Path};
use subspace_api_client::issue_writes::{ChoiceSource, IssueSaveError};
use subspace_api_client::{Client, Error, pairing::Device};
use subspace_framework::{lucide::IconName, shell::SettingsExtension};
use uuid::Uuid;

pub(crate) fn registration() -> SettingsExtension {
    SettingsExtension::new(
        "headscale",
        "Headscale",
        IconName::KeyRound,
        |window, cx| cx.new(|cx| Page::new(window, cx)).into(),
    )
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
                    let invite_network = match api.headscale_coordinator() {
                        Ok(Some(origin))
                            if crate::enrolment::coordinator().as_ref() == Some(&origin) =>
                        {
                            InviteNetwork::Managed(origin)
                        }
                        Ok(None) => InviteNetwork::Separate,
                        Ok(Some(_)) | Err(_) => InviteNetwork::Unavailable,
                    };
                    Ok::<_, Error>((people, invite_network))
                })
                .await;
            _ = page.update_in(cx, |this, window, cx| {
                match result {
                    Ok((Some(Ok(choices)), invite_network)) => {
                        this.invite_network = invite_network;
                        this.admin = true;
                        let selected = this.selected;
                        this.people.update(cx, |state, cx| {
                            state.set_items(SearchableVec::new(choices), window, cx);
                            state.set_selected_value(&selected, window, cx);
                        });
                    }
                    Ok((Some(Err(_)), invite_network)) => {
                        this.invite_network = invite_network;
                        this.message = Some("Could not load fleet members.".into());
                    }
                    Ok((None, invite_network)) => {
                        this.invite_network = invite_network;
                        this.admin = false;
                        this.selected = None;
                    }
                    Err(error) => this.message = Some(error_message(error)),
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
                        this.message = Some(error_message(error));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn create_invite(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.working || self.loading {
            return;
        }
        let target = self.selected;
        let coordinator = match &self.invite_network {
            InviteNetwork::Unavailable => return,
            InviteNetwork::Separate => None,
            InviteNetwork::Managed(origin) => Some(origin.clone()),
        };
        self.message = None;
        self.working = true;
        let name = if coordinator.is_some() {
            "subspace-enrolment.json"
        } else {
            "device-invite"
        };
        let picker = cx.prompt_for_new_path(Path::new("."), Some(name));
        cx.notify();
        cx.spawn_in(window, async move |page, cx| {
            let message = match picker.await {
                Ok(Ok(Some(path))) => Some(
                    cx.background_spawn(async move {
                        create_invite_file(&path, target, coordinator.as_deref())
                            .unwrap_or_else(|message| message)
                    })
                    .await,
                ),
                Ok(Ok(None)) => None,
                _ => Some("Could not open the save dialog. Try again.".into()),
            };
            _ = page.update_in(cx, |this, _, cx| {
                this.working = false;
                this.message = message;
                cx.notify();
            });
        })
        .detach();
    }

    fn confirm_removal(&mut self, id: Uuid, window: &mut Window, cx: &mut Context<Self>) {
        let Some(device) = self
            .devices
            .iter()
            .find(|device| device.id() == id && !device.revoked() && !device.current())
        else {
            return;
        };
        let title = format!("Revoke sign-in for {}?", device.label());
        let detail = if device.headscale().is_some() {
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

/// The invite is issued only after selecting a destination and opening a private file.
fn create_invite_file(
    path: &Path,
    member: Option<Uuid>,
    coordinator: Option<&str>,
) -> Result<String, String> {
    match path.symlink_metadata() {
        Ok(_) => return Err("A file already exists there. Choose another location.".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err("Could not open the chosen location. Try another folder.".into()),
    }
    let parent = path
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut file = tempfile::NamedTempFile::new_in(parent)
        .map_err(|_| "Could not open the chosen folder. Try another location.")?;
    let api = Client::new().map_err(error_message)?;
    let invite = if let Some(coordinator) = coordinator {
        api.issue_headscale_invite(member, coordinator)
    } else {
        api.issue_device_invite(member)
    }
    .map_err(|error| match error {
        Error::UnexpectedStatus(409) if member.is_some() => {
            "This member can already sign in. They can create an invite for their next device."
                .into()
        }
        _ => error_message(error),
    })?;
    // Keep the invite out of view state and reject a destination created during the request.
    const SAVE_ERROR: &str =
        "Could not save the issued invite. Choose another location and create a new invite.";
    if coordinator.is_some() {
        crate::enrolment::export(&invite, &mut file)?;
    } else {
        writeln!(file, "{}", invite.code().expose()).map_err(|_| SAVE_ERROR)?;
    }
    file.as_file().sync_all().map_err(|_| SAVE_ERROR)?;
    file.persist_noclobber(path).map_err(|_| SAVE_ERROR)?;
    Ok(format!(
        "Invite saved. Share it privately before it expires on {}.",
        invite.expires_at().format("%d %b at %H:%M UTC")
    ))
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
