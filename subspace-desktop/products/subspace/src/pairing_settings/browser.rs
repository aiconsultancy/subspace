mod handoff;

use super::phone_flow::self_invite;
use super::{Message, Page, error_message};
use gpui_kit::{AppContext as _, ClipboardItem, Context};
use std::time::{Duration, SystemTime};
use subspace_api_client::{
    Client, Error,
    pairing::{Invite, InviteRecord},
    signed_in_generation,
};
use url::{Host, Url};
use uuid::Uuid;

const STATUS_INTERVAL: Duration = Duration::from_secs(3);

#[derive(Clone, Copy)]
pub(super) enum BrowserAction {
    Open,
    Copy,
}

pub(super) enum BrowserInvite {
    None,
    Issuing,
    Pending {
        id: Uuid,
        expires_at: SystemTime,
        expiry_label: String,
        action: BrowserAction,
    },
    Used,
    Expired,
    Replaced,
}

impl BrowserInvite {
    pub(super) fn note(&self) -> Option<String> {
        match self {
            Self::None => None,
            Self::Issuing => Some("Creating browser invite…".into()),
            Self::Pending {
                expiry_label,
                action,
                ..
            } => {
                let progress = match action {
                    BrowserAction::Open => "Waiting for the browser to pair.",
                    BrowserAction::Copy => {
                        "Invite copied. Paste it into the browser you want to pair."
                    }
                };
                Some(format!("{progress} Expires at {expiry_label}."))
            }
            Self::Used => Some("Invite used. Browser paired.".into()),
            Self::Expired => Some("Invite expired. Create a new browser invite.".into()),
            Self::Replaced => {
                Some("Invite replaced or revoked. Create a new browser invite.".into())
            }
        }
    }

    fn pending(id: Uuid, invite: &Invite, action: BrowserAction) -> Self {
        Self::Pending {
            id,
            expires_at: invite.expires_at().into(),
            expiry_label: invite.expires_at().format("%H:%M UTC").to_string(),
            action,
        }
    }

    fn watches(&self, id: Uuid) -> bool {
        matches!(self, Self::Pending { id: current, .. } if *current == id)
    }

    fn resolved(&self, id: Uuid, result: Result<InviteRecord, Error>) -> Option<Self> {
        let Self::Pending {
            id: current,
            expires_at,
            ..
        } = self
        else {
            return None;
        };
        if *current != id {
            return None;
        }
        match result {
            Ok(record) if record.redeemed_at.is_some() => Some(Self::Used),
            Ok(record) if record.revoked_at.is_some() => Some(Self::Replaced),
            Ok(_) if *expires_at <= SystemTime::now() => Some(Self::Expired),
            Err(Error::NotFound) => Some(Self::Replaced),
            _ => None,
        }
    }
}

pub(super) fn pairing_url(raw: &str) -> Option<Url> {
    let url = Url::parse(raw).ok()?;
    let loopback = match url.host() {
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        Some(Host::Domain("localhost")) => true,
        _ => false,
    };
    (url.host().is_some()
        && (url.scheme() == "https" || (url.scheme() == "http" && loopback))
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/pair"
        && url.query().is_none()
        && url.fragment().is_none())
    .then_some(url)
}

impl Page {
    pub(super) fn keep_browser_invite(&self) -> bool {
        !matches!(self.browser_invite, BrowserInvite::None)
    }

    pub(super) fn pair_browser(&mut self, action: BrowserAction, cx: &mut Context<Self>) {
        let Some(url) = self
            .browser_url
            .clone()
            .filter(|_| !self.working && !self.loading && !self.self_invites_wait(cx))
        else {
            return;
        };
        if self.account != signed_in_generation() {
            self.message = Some(Message::Browser(
                "Reopen Headscale settings for the current account.".into(),
            ));
            cx.notify();
            return;
        }
        self.issue_browser_invite(action, url, cx);
    }

    fn issue_browser_invite(&mut self, action: BrowserAction, url: Url, cx: &mut Context<Self>) {
        let pairings = self.phone.clone();
        let generation = signed_in_generation();
        self.working = true;
        self.browser_invite = BrowserInvite::Issuing;
        self.message = None;
        cx.notify();
        cx.spawn(async move |page, cx| {
            // Only the request to the API holds the self-invite slot; the
            // browser hand-off comes after it.
            let result = self_invite(&pairings, cx, move || {
                let api = Client::new()?;
                if signed_in_generation() != generation {
                    return Err(Error::SignInNeeded);
                }
                api.issue_device_invite(None)
            })
            .await;
            _ = page.update(cx, |page, cx| {
                page.working = false;
                match result {
                    Some(result) if generation == signed_in_generation() => {
                        page.deliver_browser_invite(action, url, result, cx);
                    }
                    Some(_) => page.browser_invite = BrowserInvite::None,
                    None => {
                        page.browser_invite = BrowserInvite::None;
                        page.message = Some(Message::Browser(
                            "Another invite request is still in flight. Try again when it has finished."
                                .into(),
                        ));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn deliver_browser_invite(
        &mut self,
        action: BrowserAction,
        url: Url,
        result: Result<Invite, Error>,
        cx: &mut Context<Self>,
    ) {
        self.browser_invite = BrowserInvite::None;
        match result {
            Ok(invite) if invite.invite_id.is_some() && invite.network().is_none() => {
                self.message = deliver(action, &url, &invite, cx)
                    .err()
                    .map(Message::Browser);
                if let Some(id) = invite.invite_id {
                    self.browser_invite = BrowserInvite::pending(id, &invite, action);
                    self.watch_browser_invite(id, cx);
                }
            }
            Ok(_) => {
                self.message = Some(Message::Browser(
                    "Could not read the browser invite.".into(),
                ));
            }
            Err(error) => self.message = Some(Message::Browser(error_message(error))),
        }
    }

    fn watch_browser_invite(&self, id: Uuid, cx: &mut Context<Self>) {
        let generation = self.account;
        cx.spawn(async move |page, cx| {
            loop {
                cx.background_executor().timer(STATUS_INTERVAL).await;
                if generation != signed_in_generation() {
                    _ = page.update(cx, |page, cx| {
                        page.browser_invite = BrowserInvite::None;
                        cx.notify();
                    });
                    break;
                }
                let result = cx
                    .background_spawn(async move { Client::new()?.own_pairing_invite(id) })
                    .await;
                let pending =
                    page.update(cx, |page, cx| page.update_browser_invite(id, result, cx));
                if !matches!(pending, Ok(true)) {
                    break;
                }
            }
        })
        .detach();
    }

    fn update_browser_invite(
        &mut self,
        id: Uuid,
        result: Result<InviteRecord, Error>,
        cx: &mut Context<Self>,
    ) -> bool {
        if let Some(status) = self.browser_invite.resolved(id, result) {
            let used = matches!(status, BrowserInvite::Used);
            self.browser_invite = status;
            if matches!(self.message, Some(Message::Browser(_))) {
                self.message = None;
            }
            if used && self.selected.is_none() && !self.loading && !self.working {
                self.load_devices(cx);
            } else {
                cx.notify();
            }
            return false;
        }
        self.browser_invite.watches(id)
    }
}

fn deliver(
    action: BrowserAction,
    url: &Url,
    invite: &Invite,
    cx: &mut Context<Page>,
) -> Result<(), String> {
    match action {
        BrowserAction::Open => {
            let address = handoff::start(url, invite.code().clone()).map_err(|_| {
                "Could not open browser pairing. Copy the invite and paste it into the browser."
            })?;
            cx.open_url(&address);
        }
        BrowserAction::Copy => {
            cx.write_to_clipboard(ClipboardItem::new_string(invite.code().expose().to_owned()));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{BrowserAction, BrowserInvite, pairing_url};
    use subspace_api_client::pairing::{Invite, InviteRecord};
    use uuid::Uuid;

    #[test]
    fn only_a_web_pairing_page_is_opened() {
        assert!(pairing_url("https://web.example.test/pair").is_some());
        assert!(pairing_url("http://127.0.0.1:3000/pair").is_some());
        for url in [
            "http://web.example.test/pair",
            "https://name@web.example.test/pair",
            "https://web.example.test/pair?returnUrl=/",
            "https://web.example.test/elsewhere",
        ] {
            assert!(pairing_url(url).is_none());
        }
    }

    #[test]
    fn a_redeemed_invite_stops_being_watched() {
        let id = Uuid::from_u128(42);
        let invite: Invite = serde_json::from_value(serde_json::json!({
            "inviteId": id,
            "invite": format!("spair1.{}", "a".repeat(64)),
            "expiresAt": "2090-01-01T00:00:00Z",
        }))
        .unwrap();
        let pending = BrowserInvite::pending(id, &invite, BrowserAction::Copy);
        let record = InviteRecord {
            redeemed_at: Some("2026-01-01T00:00:00Z".parse().unwrap()),
            revoked_at: None,
            redeemed_device: None,
        };
        let used = pending.resolved(id, Ok(record)).unwrap();
        assert_eq!(used.note().as_deref(), Some("Invite used. Browser paired."));
        assert!(!used.watches(id));
    }
}
