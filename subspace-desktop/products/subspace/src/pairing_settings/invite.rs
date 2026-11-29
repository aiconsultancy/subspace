//! Create and save device invites using the Settings page.
use super::{InviteNetwork, Page, error_message};
use gpui_kit::{AppContext as _, Context, Window};
use std::{io::Write as _, path::Path};
use subspace_api_client::{Client, Error};
use uuid::Uuid;

impl Page {
    pub(super) fn create_invite(&mut self, window: &mut Window, cx: &mut Context<Self>) {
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
