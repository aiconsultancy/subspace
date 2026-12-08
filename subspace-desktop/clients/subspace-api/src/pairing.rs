//! A person's paired devices and single-use sign-in invites.
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::json;
use subspace_framework::core::Secret;
use ureq::{
    Body,
    http::{Response, StatusCode},
};
use uuid::Uuid;

use crate::{Backend, Client, Error, transport};

const INVITE_CODE_LENGTH: usize = 64;
const MEMBER_INVITE_EXISTS: &str = "urn:subspace:problem:member-invite-exists";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: Uuid,
    pub label: Option<String>,
    pub created_at: DateTime<Utc>,
    pub last_used_at: Option<DateTime<Utc>>,
    pub revoked_at: Option<DateTime<Utc>>,
    pub current: bool,
    pub headscale: Option<HeadscaleState>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HeadscaleState {
    Enrolled,
    Removing,
    Removed,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Invite {
    pub invite_id: Option<Uuid>,
    invite: Secret,
    member_id: Option<Uuid>,
    expires_at: DateTime<Utc>,
    network: Option<NetworkInvite>,
    /// The API's clock when it answered, from the response's `Date` header.
    #[serde(skip)]
    server_date: Option<DateTime<Utc>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedeemedDevice {
    pub id: Uuid,
    /// The label stored when the device paired; the API allows none.
    pub label: Option<String>,
}

pub enum MemberInvite {
    Issued { invite: Invite, member_id: Uuid },
    AlreadyCreated(Uuid),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MemberInviteConflict {
    #[serde(rename = "type")]
    kind: String,
    member_id: Option<Uuid>,
}

#[derive(Deserialize)]
pub struct NetworkInvite {
    coordinator: String,
    key: Secret,
}

impl NetworkInvite {
    pub fn coordinator(&self) -> &str {
        &self.coordinator
    }

    pub fn key(&self) -> &Secret {
        &self.key
    }
}

impl Invite {
    /// Judged by the API's clock when it sent one, so a fresh invite is not
    /// refused because this device's clock runs ahead.
    fn is_expired(&self) -> bool {
        self.expires_at <= self.server_date.unwrap_or_else(Utc::now)
    }

    /// How long the invite has left by the API's clock, or by this device's
    /// when the response had no `Date`; zero once it has expired.
    pub fn time_left(&self) -> std::time::Duration {
        (self.expires_at - self.server_date.unwrap_or_else(Utc::now))
            .to_std()
            .unwrap_or_default()
    }
    pub fn expires_at(&self) -> DateTime<Utc> {
        self.expires_at
    }
    pub fn code(&self) -> &Secret {
        &self.invite
    }

    pub fn network(&self) -> Option<&NetworkInvite> {
        self.network.as_ref()
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InviteOptions {
    #[serde(default)]
    pub headscale_coordinator: Option<String>,
    #[serde(default)]
    pub member_invite_requests: bool,
    pub browser_pairing_url: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InviteRecord {
    pub redeemed_at: Option<DateTime<Utc>>,
    pub revoked_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub redeemed_device: Option<RedeemedDevice>,
}

#[derive(Deserialize)]
struct DeviceList {
    items: Vec<Device>,
}

// qual:allow(coupling, oi) reason: "Pairing routes share account validation, authenticated transport and typed responses."
impl Client {
    pub fn pairing_invite_options(&self) -> Result<InviteOptions, Error> {
        self.pairing_available()?;
        match self.get(&["me", "pairing"], &[]) {
            // Older pairing APIs issue sign-in invites without enrolling a device in Headscale.
            Err(Error::NotFound) => Ok(InviteOptions::default()),
            result => result,
        }
    }

    /// Lists the caller's devices, or an existing member's devices as an administrator.
    pub fn paired_devices(&self, member: Option<Uuid>) -> Result<Vec<Device>, Error> {
        self.pairing_available()?;
        let list: DeviceList = match member {
            Some(id) => self.get(&["members", &id.to_string(), "devices"], &[]),
            None => self.get(&["me", "devices"], &[]),
        }?;
        Ok(list.items)
    }

    /// Reads the record of an invite for another of the caller's devices.
    pub fn own_pairing_invite(&self, id: Uuid) -> Result<InviteRecord, Error> {
        self.pairing_available()?;
        self.get(&["me", "pairing", "invites", &id.to_string()], &[])
    }

    /// Cancels a pending invite. A 200 cancelled it, whatever its body; 404 and
    /// 409 mean it was already final or not the caller's, so they succeed too.
    pub fn cancel_own_pairing_invite(&self, id: Uuid) -> Result<(), Error> {
        self.pairing_available()?;
        let url = self.endpoint(&["me", "pairing", "invites", &id.to_string()], &[])?;
        let response =
            transport::delete(self, &url, transport::READ_TIMEOUT).map_err(|_| Error::Network)?;
        if matches!(
            response.status(),
            StatusCode::NOT_FOUND | StatusCode::CONFLICT
        ) {
            return Ok(());
        }
        transport::check_response(response).map(|_| ())
    }

    /// Issues a sign-in invite once. Only the issuing response contains its code.
    pub fn issue_device_invite(&self, member: Option<Uuid>) -> Result<Invite, Error> {
        self.request_device_invite(member, None)
    }

    /// Issues a 5-minute invite for pairing a phone or tablet. Unlike the
    /// other invites, its Headscale grant is not checked here: the caller
    /// checks it, so that it still has the invite's ID to cancel one that
    /// came back without the grant it asked for.
    pub fn issue_phone_invite(&self, coordinator: Option<&str>) -> Result<Invite, Error> {
        let response = self.post_invite(
            &["me", "pairing", "invites"],
            json!({ "expiresInSeconds": 300 }),
            coordinator,
        )?;
        self.read_invite(response, None)
    }

    pub fn issue_headscale_invite(
        &self,
        member: Option<Uuid>,
        coordinator: &str,
    ) -> Result<Invite, Error> {
        self.request_device_invite(member, Some(coordinator))
    }

    /// An administrator creates a member and issues their first device invite.
    pub fn issue_member_invite(
        &self,
        request: Uuid,
        display_name: &str,
        email: Option<&str>,
        coordinator: Option<&str>,
    ) -> Result<MemberInvite, Error> {
        let response = self.post_invite(
            &["pairing", "invites"],
            json!({ "requestId": request, "displayName": display_name, "email": email }),
            coordinator,
        )?;
        if response.status() == StatusCode::CONFLICT {
            let problem: MemberInviteConflict = self.read(response)?;
            return match problem.member_id {
                Some(id) if problem.kind == MEMBER_INVITE_EXISTS => {
                    Ok(MemberInvite::AlreadyCreated(id))
                }
                _ => Err(Error::UnexpectedStatus(StatusCode::CONFLICT.as_u16())),
            };
        }
        let invite = self.read_invite(response, coordinator)?;
        let member_id = invite.member_id.ok_or(Error::InvalidResponse)?;
        Ok(MemberInvite::Issued { invite, member_id })
    }

    fn request_device_invite(
        &self,
        member: Option<Uuid>,
        coordinator: Option<&str>,
    ) -> Result<Invite, Error> {
        let (path, body) = match member {
            Some(id) => (&["pairing", "invites"][..], json!({ "memberId": id })),
            None => (&["me", "pairing", "invites"][..], json!({})),
        };
        self.request_invite(path, body, coordinator)
    }

    fn request_invite(
        &self,
        path: &[&str],
        body: serde_json::Value,
        coordinator: Option<&str>,
    ) -> Result<Invite, Error> {
        let response = self.post_invite(path, body, coordinator)?;
        self.read_invite(response, coordinator)
    }

    fn post_invite(
        &self,
        path: &[&str],
        mut body: serde_json::Value,
        coordinator: Option<&str>,
    ) -> Result<Response<Body>, Error> {
        self.pairing_available()?;
        if let Some(coordinator) = coordinator {
            body["headscaleCoordinator"] = json!(coordinator);
        }
        let url = self.endpoint(path, &[])?;
        transport::post_json(self, &url, &body, transport::READ_TIMEOUT).map_err(|_| Error::Network)
    }

    fn read_invite(
        &self,
        response: Response<Body>,
        coordinator: Option<&str>,
    ) -> Result<Invite, Error> {
        let server_date = response
            .headers()
            .get("date")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| DateTime::parse_from_rfc2822(value).ok())
            .map(|date| date.with_timezone(&Utc));
        let mut invite: Invite = self.read(transport::check_response(response)?)?;
        invite.server_date = server_date;
        let valid = invite
            .invite
            .expose()
            .strip_prefix("spair1.")
            .is_some_and(|code| {
                code.len() == INVITE_CODE_LENGTH
                    && code
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
            });
        if !valid
            || invite.is_expired()
            || (coordinator.is_some_and(|coordinator| {
                invite
                    .network()
                    .is_none_or(|grant| grant.coordinator() != coordinator)
            }))
        {
            return Err(Error::InvalidResponse);
        }
        Ok(invite)
    }

    /// Revokes a device's Subspace sign-in. The coordinator has its own node records.
    pub fn revoke_paired_device(&self, member: Option<Uuid>, id: Uuid) -> Result<(), Error> {
        self.pairing_available()?;
        let device_id = id.to_string();
        let url = match member {
            Some(member) => self.endpoint(
                &["members", &member.to_string(), "devices", &device_id],
                &[],
            ),
            None => self.endpoint(&["me", "devices", &device_id], &[]),
        }?;
        let response =
            transport::delete(self, &url, transport::READ_TIMEOUT).map_err(|_| Error::Network)?;
        let device: Device = self.read(transport::check_response(response)?)?;
        (device.id == id && device.revoked_at.is_some())
            .then_some(())
            .ok_or(Error::InvalidResponse)
    }

    pub(super) fn pairing_available(&self) -> Result<(), Error> {
        self.current()?;
        if self.backend != Backend::Subspace {
            return Err(Error::NotFound);
        }
        Ok(())
    }
}
