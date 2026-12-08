//! GPUI-free lifecycle for pairing a phone or tablet.
use super::{InviteNetwork, Page};
use gpui_kit::{AppContext as _, ClipboardItem, Context};
use std::time::Duration;
use subspace_api_client::{
    Client, Error,
    pairing::{Invite, InviteRecord},
    pairing_link::{LinkParts, PairingLink},
    signed_in_generation,
};
use subspace_framework::core::Secret;
use url::Url;
use uuid::Uuid;

const STATUS_INTERVAL: Duration = Duration::from_secs(3);

pub(super) enum State {
    Creating,
    Showing { link: Secret, expires_at: u64 },
    Expired,
    Paired { label: String },
    Failed { message: String },
    Cancelled,
}

impl State {
    pub(super) fn fail(&mut self, message: String) {
        *self = Self::Failed { message };
    }

    pub(super) fn renew(&mut self) -> bool {
        if matches!(self, Self::Expired | Self::Failed { .. }) {
            *self = Self::Creating;
            true
        } else {
            false
        }
    }

    pub(super) fn tick(&mut self, now: u64) {
        if matches!(self, Self::Showing { expires_at, .. } if *expires_at <= now) {
            *self = Self::Expired;
        }
    }

    pub(super) fn status(&mut self, redeemed_device: Option<(String, String)>) {
        if let (Self::Showing { .. }, Some((_, label))) = (&self, redeemed_device) {
            *self = Self::Paired { label };
        }
    }

    pub(super) fn cancel(&mut self) -> bool {
        let unused = matches!(self, Self::Showing { .. });
        *self = Self::Cancelled;
        unused
    }

    pub(super) fn remaining_seconds(&self, now: u64) -> Option<u64> {
        match self {
            Self::Showing { expires_at, .. } => Some(expires_at.saturating_sub(now)),
            _ => None,
        }
    }

    pub(super) fn link(&self) -> Option<&Secret> {
        match self {
            Self::Showing { link, .. } => Some(link),
            _ => None,
        }
    }

    pub(super) fn label(&self) -> Option<&str> {
        match self {
            Self::Paired { label } => Some(label),
            _ => None,
        }
    }

    pub(super) fn error(&self) -> Option<&str> {
        match self {
            Self::Failed { message } => Some(message),
            _ => None,
        }
    }
}

impl Page {
    // qual:allow(iosp) reason: "The state transition and its entity-owned poller start together so no invite can be shown without being watched."
    pub(super) fn start_phone_pairing(&mut self, cx: &mut Context<Self>) {
        if self.working
            || self.loading
            || !matches!(
                self.phone,
                State::Cancelled | State::Expired | State::Failed { .. }
            )
            || matches!(self.invite_network, InviteNetwork::Unavailable)
        {
            return;
        }
        if matches!(self.phone, State::Expired | State::Failed { .. }) {
            self.phone.renew();
        }
        self.phone = State::Creating;
        self.phone_invite_id = None;
        let network = self.invite_network.clone();
        let generation = signed_in_generation();
        cx.notify();
        Self::watch_phone_invite(generation, cx);
        cx.spawn(async move |page, cx| {
            let result = cx
                .background_spawn(async move {
                    let api = Client::new()?;
                    if generation != signed_in_generation() {
                        return Err(Error::SignInNeeded);
                    }
                    let coordinator = match network {
                        InviteNetwork::Managed(origin) => Some(origin),
                        InviteNetwork::Separate => None,
                        InviteNetwork::Unavailable => return Err(Error::NotFound),
                    };
                    let invite = api.issue_phone_invite(coordinator.as_deref())?;
                    let link = pairing_link(&api, &invite)?;
                    Ok::<_, Error>((invite, link))
                })
                .await;
            _ = page.update(cx, |page, cx| {
                if generation != signed_in_generation() {
                    page.phone = State::Cancelled;
                } else {
                    page.finish_phone_invite(result);
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn finish_phone_invite(&mut self, result: Result<(Invite, Secret), Error>) {
        match result {
            Ok((invite, link)) => match invite.invite_id {
                Some(id) => {
                    self.phone_invite_id = Some(id);
                    self.phone = State::Showing {
                        link,
                        expires_at: invite.expires_at().timestamp().max(0) as u64,
                    };
                }
                None => {
                    self.phone = State::Failed {
                        message: "Could not read the pairing invite.".into(),
                    }
                }
            },
            Err(_) => {
                self.phone_invite_id = None;
                self.phone = State::Failed {
                    message:
                        "Could not create a pairing invite. Check your connection and try again."
                            .into(),
                };
            }
        }
    }

    fn watch_phone_invite(generation: Option<u64>, cx: &mut Context<Self>) {
        cx.spawn(async move |page, cx| {
            loop {
                cx.background_executor().timer(STATUS_INTERVAL).await;
                if generation != signed_in_generation() {
                    _ = page.update(cx, |page, cx| {
                        page.phone = State::Cancelled;
                        page.phone_invite_id = None;
                        cx.notify();
                    });
                    break;
                }
                let current = page.update(cx, |page, _| {
                    (
                        page.phone_invite_id,
                        matches!(page.phone, State::Creating | State::Showing { .. }),
                    )
                });
                let Ok((Some(id), true)) = current else {
                    if matches!(current, Ok((None, true))) {
                        continue;
                    }
                    break;
                };
                let result = cx
                    .background_spawn(async move { Client::new()?.own_pairing_invite(id) })
                    .await;
                let pending = page.update(cx, |page, cx| page.update_phone_status(id, result, cx));
                if !matches!(pending, Ok(true)) {
                    break;
                }
            }
        })
        .detach();
    }

    fn update_phone_status(
        &mut self,
        id: Uuid,
        result: Result<InviteRecord, Error>,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.phone_invite_id != Some(id) {
            return false;
        }
        match result {
            Ok(record) if record.redeemed_device.is_some() => {
                let Some(device) = record.redeemed_device else {
                    return false;
                };
                let label = device.label.unwrap_or_else(|| "an unnamed device".into());
                self.phone.status(Some((device.id.to_string(), label)));
                cx.notify();
                false
            }
            Ok(record) if record.revoked_at.is_some() => {
                self.phone
                    .fail("This invite is no longer available.".into());
                cx.notify();
                false
            }
            Err(Error::NotFound) => {
                self.phone
                    .fail("This invite is no longer available.".into());
                cx.notify();
                false
            }
            _ => {
                self.phone.tick(unix_now());
                cx.notify();
                matches!(self.phone, State::Showing { .. })
            }
        }
    }

    pub(super) fn renew_phone_invite(&mut self, cx: &mut Context<Self>) {
        self.start_phone_pairing(cx);
    }

    pub(super) fn close_phone_pairing(&mut self, cx: &mut Context<Self>) {
        let cancel = self.phone.cancel();
        let id = cancel.then_some(self.phone_invite_id).flatten();
        self.phone_invite_id = None;
        cx.notify();
        if let Some(id) = id {
            cx.spawn(async move |_, cx| {
                let _ = cx
                    .background_spawn(async move {
                        let _ = Client::new()?.cancel_own_pairing_invite(id);
                        Ok::<(), Error>(())
                    })
                    .await;
            })
            .detach();
        }
    }

    pub(super) fn copy_phone_link(&self, cx: &mut Context<Self>) {
        if let Some(link) = self.phone.link() {
            cx.write_to_clipboard(ClipboardItem::new_string(link.expose().to_owned()));
        }
    }
}

fn pairing_link(api: &Client, invite: &Invite) -> Result<Secret, Error> {
    let api_url = Url::parse(api.api_origin()).map_err(|_| Error::InvalidResponse)?;
    let grant = invite.network();
    let control = grant
        .map(|grant| Url::parse(grant.coordinator()))
        .transpose()
        .map_err(|_| Error::InvalidResponse)?;
    let link = PairingLink::new(LinkParts {
        api: &api_url,
        invite: invite.code().expose(),
        expires_at: invite.expires_at().timestamp().max(0) as u64,
        control: control.as_ref(),
        key: grant.map(|grant| grant.key().expose()),
        ca_fingerprint: None,
    })
    .map_err(|_| Error::InvalidResponse)?;
    Ok(link.encode())
}

pub(super) fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(test)]
mod tests {
    use super::State;
    use subspace_framework::core::Secret;

    fn now() -> u64 {
        1_800_000_000
    }

    #[test]
    fn showing_expires_and_can_be_renewed() {
        let mut state = State::Showing {
            link: Secret::new("private-link"),
            expires_at: now() + 300,
        };
        assert_eq!(state.remaining_seconds(now()), Some(300));
        state.tick(now() + 300);
        assert!(state.remaining_seconds(now()).is_none());
        assert!(state.renew());
        assert!(state.link().is_none());
    }

    #[test]
    fn redeemed_status_pairs_with_label_and_does_not_cancel() {
        let mut state = State::Showing {
            link: Secret::new("private-link"),
            expires_at: now() + 300,
        };
        state.status(Some(("device-id".into(), "Test phone".into())));
        assert_eq!(state.label(), Some("Test phone"));
        assert!(!state.cancel());
    }

    #[test]
    fn close_only_requests_cancellation_for_showing_invite() {
        let mut state = State::Creating;
        assert!(!state.cancel());
        let mut state = State::Showing {
            link: Secret::new("private-link"),
            expires_at: now() + 300,
        };
        assert!(state.cancel());
    }

    #[test]
    fn failed_state_can_be_retried() {
        let mut state = State::Creating;
        state.fail("Unavailable".into());
        assert_eq!(state.error(), Some("Unavailable"));
        assert!(state.renew());
    }
}
