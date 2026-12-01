//! Create and save device invites using the Settings page.
use super::{InviteNetwork, Message, Page, error_message};
use gpui_kit::{App, AppContext as _, Context, WeakEntity};
use std::{io::Write as _, path::Path};
use subspace_api_client::{Client, Error, pairing::Invite};
use ureq::http::StatusCode;
use uuid::Uuid;

pub(super) enum Recipient {
    Device(Option<Uuid>),
    NewMember {
        request: Uuid,
        name: String,
        email: Option<String>,
    },
}

enum SaveFailure {
    Retry(String),
    Uncertain,
    InvalidDetails,
    CheckMembers(&'static str),
}

impl From<&str> for SaveFailure {
    fn from(message: &str) -> Self {
        Self::Retry(message.into())
    }
}

impl SaveFailure {
    fn message(self) -> String {
        match self {
            Self::Retry(message) => message,
            Self::Uncertain => {
                "Could not confirm the invite. Save again to retry this request.".into()
            }
            Self::InvalidDetails => "Enter a valid display name and optional email address.".into(),
            Self::CheckMembers(message) => message.into(),
        }
    }
}

impl Page {
    pub(super) fn create_invite(&mut self, cx: &mut Context<Self>) {
        self.save_invite(Recipient::Device(self.selected), cx);
    }

    pub(super) fn save_invite(&mut self, target: Recipient, cx: &mut Context<Self>) {
        if self.working
            || self.loading
            || (matches!(target, Recipient::NewMember { .. }) && !self.member_invites)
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
        if new_member && let Some(draft) = &mut self.new_member {
            draft.in_flight = true;
        }
        let name = if coordinator.is_some() {
            "subspace-enrolment.json"
        } else {
            "device-invite"
        };
        let picker = cx.prompt_for_new_path(Path::new("."), Some(name));
        cx.notify();
        cx.spawn(async move |page, cx| {
            let result = match picker.await {
                Ok(Ok(Some(path))) => Some(
                    cx.background_spawn(async move {
                        create_invite_file(&path, target, coordinator.as_deref())
                    })
                    .await,
                ),
                Ok(Ok(None)) => None,
                _ => Some(Err("Could not open the save dialog. Try again.".into())),
            };
            cx.update(|cx| complete_invite(&page, result, new_member, cx));
        })
        .detach();
    }

    fn finish_invite(
        &mut self,
        result: Option<Result<String, SaveFailure>>,
        new_member: bool,
        cx: &mut Context<Self>,
    ) -> bool {
        self.working = false;
        let check_members = matches!(&result, Some(Ok(_) | Err(SaveFailure::CheckMembers(_))));
        if new_member {
            self.finish_member_invite(&result, check_members);
        }
        self.message = result.map(|result| {
            let text = result.unwrap_or_else(SaveFailure::message);
            if new_member {
                Message::MemberInvite(text)
            } else {
                Message::Device(text)
            }
        });
        cx.notify();
        new_member && check_members
    }

    fn finish_member_invite(
        &mut self,
        result: &Option<Result<String, SaveFailure>>,
        confirmed: bool,
    ) {
        if confirmed {
            self.new_member = None;
        } else if let Some(draft) = &mut self.new_member {
            draft.in_flight = false;
            match result {
                Some(Err(SaveFailure::Uncertain)) => draft.uncertain = true,
                Some(Err(SaveFailure::InvalidDetails)) => draft.uncertain = false,
                _ => {}
            }
        }
    }
}

fn complete_invite(
    page: &WeakEntity<Page>,
    result: Option<Result<String, SaveFailure>>,
    new_member: bool,
    cx: &mut App,
) {
    let refresh = page.update(cx, |this, cx| {
        this.finish_invite(result, new_member, cx)
            .then_some(this.window)
    });
    if let Ok(Some(window)) = refresh {
        _ = window.update(cx, |_, window, cx| {
            _ = page.update(cx, |this, cx| this.load_members(window, cx));
        });
    }
}

/// The invite is issued only after selecting a destination and opening a private file.
fn create_invite_file(
    path: &Path,
    target: Recipient,
    coordinator: Option<&str>,
) -> Result<String, SaveFailure> {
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
    let api = Client::new().map_err(|error| SaveFailure::Retry(error_message(error)))?;
    let invite = issue_invite(&api, &target, coordinator)?;
    persist_invite(file, path, &invite, coordinator.is_some()).map_err(|()| match target {
        Recipient::NewMember { .. } => SaveFailure::CheckMembers(
            "The member was added. The invite could not be saved. Create a recovery invite for that member.",
        ),
        Recipient::Device(_) => SaveFailure::from(
            "Could not save the issued invite. Choose another location and create a new invite.",
        ),
    })?;
    Ok(format!(
        "Invite saved. Share it privately before it expires on {}.",
        invite.expires_at().format("%d %b at %H:%M UTC")
    ))
}

fn issue_invite(
    api: &Client,
    target: &Recipient,
    coordinator: Option<&str>,
) -> Result<Invite, SaveFailure> {
    match target {
        Recipient::Device(member) => match coordinator {
            Some(coordinator) => api.issue_headscale_invite(*member, coordinator),
            None => api.issue_device_invite(*member),
        },
        Recipient::NewMember {
            request,
            name,
            email,
        } => api.issue_member_invite(*request, name, email.as_deref(), coordinator),
    }
    .map_err(|error| match (error, target) {
        (Error::UnexpectedStatus(400), Recipient::NewMember { .. }) => SaveFailure::InvalidDetails,
        (Error::UnexpectedStatus(409), Recipient::NewMember { .. }) => SaveFailure::CheckMembers(
            "The member was already added. Create a recovery invite for that member.",
        ),
        (error, Recipient::NewMember { .. }) if creation_may_have_succeeded(error) => {
            SaveFailure::Uncertain
        }
        (Error::UnexpectedStatus(409), Recipient::Device(Some(_))) => {
            "This member can already sign in. They can create an invite for their next device."
                .into()
        }
        (error, _) => SaveFailure::Retry(error_message(error)),
    })
}

fn creation_may_have_succeeded(error: Error) -> bool {
    match error {
        Error::Network | Error::InvalidResponse => true,
        Error::UnexpectedStatus(code) => {
            StatusCode::from_u16(code).is_ok_and(|code| code.is_server_error())
        }
        _ => false,
    }
}

/// Keep the invite out of view state and reject a destination created during the request.
fn persist_invite(
    mut file: tempfile::NamedTempFile,
    path: &Path,
    invite: &Invite,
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

#[cfg(test)]
mod tests;
