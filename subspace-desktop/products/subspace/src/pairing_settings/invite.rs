//! Create and save device invites using the Settings page.
use super::phone_flow::{PhonePairings, self_invite};
use super::{InviteNetwork, Message, Page, error_message};
use gpui_kit::{AppContext as _, AsyncApp, Context, Entity};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use subspace_api_client::{
    Client, Error,
    pairing::{Invite, MemberInvite},
};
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
    RecoverMember(Uuid, &'static str),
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
            Self::RecoverMember(_, message) => message.into(),
        }
    }

    fn recovery_member(&self) -> Option<Uuid> {
        match self {
            Self::RecoverMember(member, _) => Some(*member),
            _ => None,
        }
    }
}

impl Page {
    pub(super) fn create_invite(&mut self, cx: &mut Context<Self>) {
        self.save_invite(Recipient::Device(self.selected), cx);
    }

    pub(super) fn create_sign_in_invite(&mut self, cx: &mut Context<Self>) {
        self.save_invite_for(
            Recipient::Device(self.selected),
            InviteNetwork::Separate,
            cx,
        );
    }

    pub(super) fn save_invite(&mut self, target: Recipient, cx: &mut Context<Self>) {
        self.save_invite_for(target, self.invite_network.clone(), cx);
    }

    fn save_invite_for(
        &mut self,
        target: Recipient,
        network: InviteNetwork,
        cx: &mut Context<Self>,
    ) {
        if self.working
            || self.loading
            || (matches!(target, Recipient::NewMember { .. }) && !self.member_invites)
            || (matches!(target, Recipient::Device(None)) && self.device_invites_wait(cx))
        {
            return;
        }
        let new_member = matches!(target, Recipient::NewMember { .. });
        let coordinator = match network {
            InviteNetwork::Unavailable => return,
            InviteNetwork::Separate => None,
            InviteNetwork::Managed(origin) => Some(origin),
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
        let pairings = self.phone.clone();
        cx.notify();
        cx.spawn(async move |page, cx| {
            let result = match picker.await {
                Ok(Ok(Some(path))) => {
                    Some(save_invite_file(path, target, coordinator, &pairings, cx).await)
                }
                Ok(Ok(None)) => None,
                _ => Some(Err("Could not open the save dialog. Try again.".into())),
            };
            _ = page.update(cx, |page, cx| page.finish_invite(result, new_member, cx));
        })
        .detach();
    }

    fn finish_invite(
        &mut self,
        result: Option<Result<String, SaveFailure>>,
        new_member: bool,
        cx: &mut Context<Self>,
    ) {
        self.working = false;
        let recovery = match &result {
            Some(Err(failure)) => failure.recovery_member(),
            _ => None,
        };
        let check_members = new_member && (matches!(&result, Some(Ok(_))) || recovery.is_some());
        if new_member {
            self.finish_member_invite(&result, check_members);
        }
        self.message = result.map(|result| {
            let text = result.unwrap_or_else(SaveFailure::message);
            if new_member {
                Message::MemberInvite { text, recovery }
            } else {
                Message::Device(text)
            }
        });
        if let Some(member) = recovery {
            self.selected = Some(member);
            self.devices.clear();
        }
        if check_members {
            self.load_members(cx);
        } else {
            cx.notify();
        }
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

/// The invite is issued only after selecting a destination and opening a
/// private file. An invite for the signed-in person is requested in their
/// one self-invite slot, held only around the request to the API.
async fn save_invite_file(
    path: PathBuf,
    target: Recipient,
    coordinator: Option<String>,
    pairings: &Entity<PhonePairings>,
    cx: &mut AsyncApp,
) -> Result<String, SaveFailure> {
    let file = {
        let path = path.clone();
        cx.background_spawn(async move { open_invite_file(&path) })
            .await?
    };
    let managed = coordinator.is_some();
    let issued = if matches!(target, Recipient::Device(None)) {
        self_invite(pairings, cx, move || {
            request_invite(&target, coordinator.as_deref())
        })
        .await
        .ok_or_else(|| SaveFailure::from(SELF_INVITE_BUSY))?
    } else {
        cx.background_spawn(async move { request_invite(&target, coordinator.as_deref()) })
            .await
    }?;
    cx.background_spawn(async move { persist_issued(file, &path, issued, managed) })
        .await
}

const SELF_INVITE_BUSY: &str =
    "Another invite request is still in flight. Try again when it has finished.";

/// Opens a private temporary file beside `path`, which must not exist yet.
fn open_invite_file(path: &Path) -> Result<tempfile::NamedTempFile, SaveFailure> {
    match path.symlink_metadata() {
        Ok(_) => return Err("A file already exists there. Choose another location.".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err("Could not open the chosen location. Try another folder.".into()),
    }
    let parent = path
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    tempfile::NamedTempFile::new_in(parent)
        .map_err(|_| "Could not open the chosen folder. Try another location.".into())
}

fn request_invite(
    target: &Recipient,
    coordinator: Option<&str>,
) -> Result<(Invite, Option<Uuid>), SaveFailure> {
    let api = Client::new().map_err(|error| SaveFailure::Retry(error_message(error)))?;
    issue_invite(&api, target, coordinator)
}

fn persist_issued(
    file: tempfile::NamedTempFile,
    path: &Path,
    (invite, member): (Invite, Option<Uuid>),
    managed: bool,
) -> Result<String, SaveFailure> {
    persist_invite(file, path, &invite, managed).map_err(|()| match member {
        Some(member) => SaveFailure::RecoverMember(
            member,
            "The member was added. The invite could not be saved.",
        ),
        None => SaveFailure::from(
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
) -> Result<(Invite, Option<Uuid>), SaveFailure> {
    match target {
        Recipient::Device(member) => (match coordinator {
            Some(coordinator) => api.issue_headscale_invite(*member, coordinator),
            None => api.issue_device_invite(*member),
        })
        .map(|invite| (invite, None))
        .map_err(|error| match (error, member) {
            (Error::UnexpectedStatus(409), Some(_)) => {
                "This member can already sign in. They can create an invite for their next device."
                    .into()
            }
            (error, _) => SaveFailure::Retry(error_message(error)),
        }),
        Recipient::NewMember {
            request,
            name,
            email,
        } => match api.issue_member_invite(*request, name, email.as_deref(), coordinator) {
            Ok(MemberInvite::Issued { invite, member_id }) => Ok((invite, Some(member_id))),
            Ok(MemberInvite::AlreadyCreated(member)) => Err(SaveFailure::RecoverMember(
                member,
                "The member was already added.",
            )),
            Err(Error::UnexpectedStatus(400)) => Err(SaveFailure::InvalidDetails),
            Err(error) if creation_may_have_succeeded(error) => Err(SaveFailure::Uncertain),
            Err(error) => Err(SaveFailure::Retry(error_message(error))),
        },
    }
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
