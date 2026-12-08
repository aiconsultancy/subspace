//! Runs Pair a phone or tablet for the Settings page: issues the invite,
//! counts down, reads its status and cancels it when the screen closes.
use super::{InviteNetwork, Page, phone};
use gpui_kit::{App, AppContext as _, AsyncApp, ClipboardItem, Context, WeakEntity};
use std::time::Duration;
use subspace_api_client::{Client, Error, signed_in_generation};
use url::Url;
use uuid::Uuid;

const TICK: Duration = Duration::from_secs(1);

impl Page {
    pub(super) fn start_phone_pairing(&mut self, cx: &mut Context<Self>) {
        let managed = match &self.invite_network {
            InviteNetwork::Managed(origin) => Some(origin.clone()),
            InviteNetwork::Separate => None,
            InviteNetwork::Unavailable => return,
        };
        if self.working || self.loading {
            return;
        }
        let Some(attempt) = self.phone.open() else {
            return;
        };
        self.phone_qr = None;
        cx.notify();
        let generation = signed_in_generation();
        cx.spawn(async move |page, cx| {
            let result = cx
                .background_spawn(async move { issue(generation, managed) })
                .await;
            let orphan = page
                .update(cx, |page, cx| page.finish_phone_invite(attempt, result, cx))
                .ok()
                .flatten();
            match orphan {
                Some(id) => cancel(id, cx),
                None => watch(page, attempt, generation, cx).await,
            }
        })
        .detach();
    }

    fn finish_phone_invite(
        &mut self,
        attempt: u64,
        result: Result<phone::Shown, phone::Failure>,
        cx: &mut Context<Self>,
    ) -> Option<Uuid> {
        let orphan = self.phone.created(attempt, result);
        self.phone_qr = self.phone.link().and_then(super::phone_view::qr_image);
        cx.notify();
        orphan
    }

    /// Advances the countdown; returns the invite whose status is due.
    fn tick_phone_pairing(
        &mut self,
        attempt: u64,
        poll: bool,
        cx: &mut Context<Self>,
    ) -> Option<Uuid> {
        self.phone.tick(phone::unix_now());
        cx.notify();
        self.phone.shown_invite(attempt).filter(|_| poll)
    }

    fn apply_phone_status(&mut self, id: Uuid, status: phone::Status, cx: &mut Context<Self>) {
        self.phone.status(id, status);
        if matches!(self.phone.state(), phone::State::Paired { .. }) && self.selected.is_none() {
            self.load_devices(cx);
        }
        cx.notify();
    }

    pub(super) fn close_phone_pairing(&mut self, cx: &mut App) {
        self.phone_qr = None;
        if let Some(id) = self.phone.close() {
            cx.background_spawn(async move { cancel_now(id) }).detach();
        }
    }

    pub(super) fn copy_phone_link(&self, cx: &mut Context<Self>) {
        if let Some(link) = self.phone.link() {
            cx.write_to_clipboard(ClipboardItem::new_string(link.expose().to_owned()));
        }
    }
}

/// Counts down each second and reads the invite's status every few seconds,
/// until the attempt ends, the page goes or the account changes.
async fn watch(page: WeakEntity<Page>, attempt: u64, generation: Option<u64>, cx: &mut AsyncApp) {
    for tick in 1.. {
        cx.background_executor().timer(TICK).await;
        if generation != signed_in_generation() {
            _ = page.update(cx, |page, cx| page.close_phone_pairing(cx));
            return;
        }
        let poll = tick % phone::STATUS_EVERY_TICKS == 0;
        let Ok(due) = page.update(cx, |page, cx| {
            page.phone
                .is_live(attempt)
                .then(|| page.tick_phone_pairing(attempt, poll, cx))
        }) else {
            return;
        };
        match due {
            None => return,
            Some(None) => {}
            Some(Some(id)) => {
                let status = cx.background_spawn(async move { status(id) }).await;
                _ = page.update(cx, |page, cx| page.apply_phone_status(id, status, cx));
            }
        }
    }
}

fn issue(
    generation: Option<u64>,
    coordinator: Option<String>,
) -> Result<phone::Shown, phone::Failure> {
    let api = Client::new().map_err(|_| phone::Failure::Issue)?;
    if generation != signed_in_generation() {
        return Err(phone::Failure::Issue);
    }
    let ca_fingerprint = crate::enrolment::api_ca_pem()
        .map(|pem| subspace_api_client::private_root_fingerprint(&pem))
        .transpose()
        .map_err(|_| phone::Failure::PrivateRoot)?;
    let origin = link_api_origin(&api).ok_or(phone::Failure::Issue)?;
    let (invite, _) = api
        .issue_phone_invite(coordinator.as_deref())
        .map_err(|_| phone::Failure::Issue)?;
    phone::shown(
        &invite,
        &origin,
        coordinator.is_some(),
        ca_fingerprint.as_deref(),
    )
}

/// The API origin the phone uses. A capture build talks to a loopback HTTP
/// fixture, which no pairing link may name, so it shows a fictional origin.
fn link_api_origin(api: &Client) -> Option<Url> {
    #[cfg(feature = "capture")]
    if crate::capturing() {
        return Url::parse("https://api.example.test").ok();
    }
    Url::parse(api.api_origin()).ok()
}

fn status(id: Uuid) -> phone::Status {
    match Client::new().and_then(|api| api.own_pairing_invite(id)) {
        Ok(record) => phone::Status::from_record(record),
        Err(Error::NotFound) => phone::Status::Gone,
        Err(_) => phone::Status::Pending,
    }
}

fn cancel(id: Uuid, cx: &mut AsyncApp) {
    cx.background_spawn(async move { cancel_now(id) }).detach();
}

/// Cancels an unused invite. The outcome is not awaited: a redeemed or
/// expired invite answers 409, which leaves it unchanged.
fn cancel_now(id: Uuid) {
    _ = Client::new().and_then(|api| api.cancel_own_pairing_invite(id));
}
