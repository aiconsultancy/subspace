//! Create and save device invites using the Settings page.
use super::{InviteNetwork, Page, error_message};
use gpui_kit::{AppContext as _, Context, Window};
use std::{io::Write as _, path::Path};
use subspace_api_client::{Client, Error};
use uuid::Uuid;

pub(super) enum Recipient {
    Device(Option<Uuid>),
    NewMember { name: String, email: Option<String> },
}

impl Page {
    pub(super) fn create_invite(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.save_invite(Recipient::Device(self.selected), window, cx);
    }

    pub(super) fn save_invite(
        &mut self,
        target: Recipient,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.working
            || self.loading
            || (matches!(target, Recipient::NewMember { .. }) && !self.admin)
        {
            return;
        }
        let new_member = matches!(target, Recipient::NewMember { .. });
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
                    })
                    .await,
                ),
                Ok(Ok(None)) => None,
                _ => Some(Err("Could not open the save dialog. Try again.".into())),
            };
            _ = page.update_in(cx, |this, window, cx| {
                this.working = false;
                let saved = new_member && message.as_ref().is_some_and(Result::is_ok);
                this.message = message.map(|result| result.unwrap_or_else(|error| error));
                if saved {
                    this.new_member = None;
                    this.load_members(window, cx);
                }
                cx.notify();
            });
        })
        .detach();
    }
}

/// The invite is issued only after selecting a destination and opening a private file.
fn create_invite_file(
    path: &Path,
    target: Recipient,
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
    let file = tempfile::NamedTempFile::new_in(parent)
        .map_err(|_| "Could not open the chosen folder. Try another location.")?;
    let api = Client::new().map_err(error_message)?;
    let invite = match &target {
        Recipient::Device(member) => match coordinator {
            Some(coordinator) => api.issue_headscale_invite(*member, coordinator),
            None => api.issue_device_invite(*member),
        },
        Recipient::NewMember { name, email } => {
            api.issue_member_invite(name, email.as_deref(), coordinator)
        }
    }
    .map_err(|error| match (error, &target) {
        (Error::UnexpectedStatus(400), Recipient::NewMember { .. }) => {
            "Enter a valid display name and optional email address.".into()
        }
        (Error::Network | Error::InvalidResponse, Recipient::NewMember { .. }) => {
            "Could not confirm the invite. Refresh devices and check for the new member before trying again.".into()
        }
        (Error::UnexpectedStatus(409), Recipient::Device(Some(_))) => {
            "This member can already sign in. They can create an invite for their next device."
                .into()
        }
        (error, _) => error_message(error),
    })?;
    let error = match target {
        Recipient::NewMember { .. } => {
            "The member was added, but the invite could not be saved. Refresh devices and create a recovery invite for that member."
        }
        Recipient::Device(_) => {
            "Could not save the issued invite. Choose another location and create a new invite."
        }
    };
    persist_invite(file, path, &invite, coordinator.is_some()).map_err(|()| error)?;

    Ok(format!(
        "Invite saved. Share it privately before it expires on {}.",
        invite.expires_at().format("%d %b at %H:%M UTC")
    ))
}

/// Keep the invite out of view state and reject a destination created during the request.
fn persist_invite(
    mut file: tempfile::NamedTempFile,
    path: &Path,
    invite: &subspace_api_client::pairing::Invite,
    managed: bool,
) -> Result<(), ()> {
    if managed {
        crate::enrolment::export(invite, &mut file).map_err(|_| ())?;
    } else {
        writeln!(file, "{}", invite.code().expose()).map_err(|_| ())?;
    }
    file.as_file().sync_all().map_err(|_| ())?;
    file.persist_noclobber(path).map_err(|_| ())?;
    Ok(())
}
