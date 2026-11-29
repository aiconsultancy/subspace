//! A person's paired devices and single-use sign-in invites.
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::json;
use subspace_framework::core::Secret;
use uuid::Uuid;

use crate::{Backend, Client, Error, transport};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    id: Uuid,
    label: Option<String>,
    created_at: DateTime<Utc>,
    last_used_at: Option<DateTime<Utc>>,
    revoked_at: Option<DateTime<Utc>>,
    current: bool,
    headscale: Option<HeadscaleState>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HeadscaleState {
    Enrolled,
    Removing,
    Removed,
}

impl Device {
    pub fn id(&self) -> Uuid {
        self.id
    }
    pub fn label(&self) -> &str {
        self.label.as_deref().unwrap_or("Unnamed device")
    }
    pub fn added(&self) -> DateTime<Utc> {
        self.created_at
    }
    pub fn last_used(&self) -> Option<DateTime<Utc>> {
        self.last_used_at
    }
    pub fn revoked(&self) -> bool {
        self.revoked_at.is_some()
    }
    pub fn current(&self) -> bool {
        self.current
    }
    pub fn headscale(&self) -> Option<HeadscaleState> {
        self.headscale
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Invite {
    invite: Secret,
    expires_at: DateTime<Utc>,
    network: Option<NetworkInvite>,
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
    fn is_expired(&self) -> bool {
        self.expires_at <= Utc::now()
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairingCapabilities {
    #[serde(default)]
    headscale_coordinator: Option<String>,
}

#[derive(Deserialize)]
struct DeviceList {
    items: Vec<Device>,
}

impl Client {
    pub fn headscale_coordinator(&self) -> Result<Option<String>, Error> {
        self.pairing_available()?;
        let capabilities: PairingCapabilities = self.get(&["pairing"], &[])?;
        Ok(capabilities.headscale_coordinator)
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

    /// Issues a sign-in invite once. Only the issuing response contains its code.
    pub fn issue_device_invite(&self, member: Option<Uuid>) -> Result<Invite, Error> {
        self.request_device_invite(member, None)
    }

    pub fn issue_headscale_invite(
        &self,
        member: Option<Uuid>,
        coordinator: &str,
    ) -> Result<Invite, Error> {
        self.request_device_invite(member, Some(coordinator))
    }

    fn request_device_invite(
        &self,
        member: Option<Uuid>,
        coordinator: Option<&str>,
    ) -> Result<Invite, Error> {
        self.pairing_available()?;
        let (path, mut body) = match member {
            Some(id) => (&["pairing", "invites"][..], json!({ "memberId": id })),
            None => (&["me", "pairing", "invites"][..], json!({})),
        };
        if let Some(coordinator) = coordinator {
            body["headscaleCoordinator"] = json!(coordinator);
        }
        let url = self.endpoint(path, &[])?;
        let response = transport::post_json(self, &url, &body, transport::READ_TIMEOUT)
            .map_err(|_| Error::Network)?;
        let invite: Invite = self.read(transport::check_response(response)?)?;
        let valid = invite
            .invite
            .expose()
            .strip_prefix("spair1.")
            .is_some_and(|code| {
                code.len() == 64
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
        (device.id() == id && device.revoked())
            .then_some(())
            .ok_or(Error::InvalidResponse)
    }

    fn pairing_available(&self) -> Result<(), Error> {
        self.current()?;
        if self.backend != Backend::Subspace {
            return Err(Error::NotFound);
        }
        Ok(())
    }
}
