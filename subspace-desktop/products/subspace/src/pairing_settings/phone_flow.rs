//! The app's one Pair a phone or tablet attempt. It lives outside every
//! Settings page, so replacing or closing a page or window cannot lose an
//! invite: it issues the invite, counts it down, reads its status and cancels
//! it. Settings pages only render it.
use std::sync::Arc;
use std::time::{Duration, Instant};

use gpui_kit::{App, AppContext as _, ClipboardItem, Context, Entity, EventEmitter, Global, Image};
use subspace_api_client::signed_in_generation;
use uuid::Uuid;

use super::phone::{self, Cancelled, Failure, Finished, Issued, PhonePairing, State, Status};
use super::phone_api::{self, Connect, PairingApi};

const TICK: Duration = Duration::from_secs(1);

pub(super) struct PhonePairings {
    machine: PhonePairing,
    connect: Connect,
    /// The current attempt's account, which issued its invite.
    api: Option<Arc<dyn PairingApi>>,
    coordinator: Option<String>,
    qr: Option<Arc<Image>>,
    copied: bool,
    /// Whether this attempt's pairing has been announced.
    paired_reported: bool,
}

/// What a Settings page draws. It holds no secret.
#[derive(Clone)]
pub(super) enum Screen {
    Creating,
    Showing(Showing),
    Confirming,
    Expired,
    Paired(Option<String>),
    Failed(Failure),
}

/// A shown invite as drawn: its QR code and countdown, never its link.
#[derive(Clone)]
pub(super) struct Showing {
    pub(super) qr: Option<Arc<Image>>,
    pub(super) seconds: u64,
    pub(super) sign_in_only: bool,
    pub(super) copied: bool,
}

/// Emitted when a shown invite has paired a device.
pub(super) struct Paired;

impl EventEmitter<Paired> for PhonePairings {}

struct Coordinator(Entity<PhonePairings>);

impl Global for Coordinator {}

/// The app's coordinator, created on first use.
pub(super) fn coordinator(cx: &mut App) -> Entity<PhonePairings> {
    match cx.try_global::<Coordinator>() {
        Some(coordinator) => coordinator.0.clone(),
        None => install(phone_api::connect, cx),
    }
}

/// Replaces the coordinator, connecting through `connect`.
pub(super) fn install(connect: Connect, cx: &mut App) -> Entity<PhonePairings> {
    let pairings = cx.new(|_| PhonePairings {
        machine: PhonePairing::default(),
        connect,
        api: None,
        coordinator: None,
        qr: None,
        copied: false,
        paired_reported: false,
    });
    cx.set_global(Coordinator(pairings.clone()));
    pairings
}

/// Closes the screen, if there is one, when the Settings showing it goes.
pub(super) fn close(cx: &mut App) {
    let pairings = cx
        .try_global::<Coordinator>()
        .map(|coordinator| coordinator.0.clone());
    if let Some(pairings) = pairings {
        pairings.update(cx, PhonePairings::close);
    }
}

impl PhonePairings {
    /// The screen for the signed-in account, if it has one open.
    pub(super) fn screen(&self, now: Instant) -> Option<Screen> {
        if !self.machine.belongs_to(signed_in_generation()) {
            return None;
        }
        Some(match &self.machine.state {
            State::Closed => return None,
            State::Creating => Screen::Creating,
            State::Showing(shown) => Screen::Showing(Showing {
                qr: self.qr.clone(),
                seconds: self.machine.remaining_seconds(now).unwrap_or_default(),
                sign_in_only: shown.sign_in_only,
                copied: self.copied,
            }),
            State::Confirming(_) => Screen::Confirming,
            State::Expired => Screen::Expired,
            State::Paired { label } => Screen::Paired(label.clone()),
            State::Failed(failure) => Screen::Failed(*failure),
        })
    }

    /// Puts the screen in `state` for render tests.
    #[cfg(test)]
    pub(super) fn set_state(&mut self, state: State, cx: &mut Context<Self>) {
        self.machine.state = state;
        self.qr = self.machine.link().and_then(super::phone_view::qr_image);
        cx.notify();
    }

    /// Opens the screen with a new invite, managed by `coordinator` when given.
    pub(super) fn open(&mut self, coordinator: Option<String>, cx: &mut Context<Self>) {
        if self.machine.is_under_way() {
            return;
        }
        let account = signed_in_generation();
        self.qr = None;
        self.copied = false;
        self.paired_reported = false;
        cx.notify();
        let Some(api) = (self.connect)() else {
            self.machine.fail(account, Failure::Issue);
            return;
        };
        self.api = Some(api);
        self.coordinator = coordinator;
        if let Some(attempt) = self.machine.open(account) {
            self.issue(attempt, cx);
        }
    }

    pub(super) fn close(&mut self, cx: &mut Context<Self>) {
        if let Some((id, until)) = self.machine.close()
            && let Some(api) = self.api.clone()
        {
            cancel(api, id, until, cx);
        }
        self.qr = None;
        self.copied = false;
        cx.notify();
    }

    pub(super) fn copy(&mut self, cx: &mut Context<Self>) {
        if !self.machine.belongs_to(signed_in_generation()) {
            return;
        }
        if let Some(link) = self.machine.link() {
            cx.write_to_clipboard(ClipboardItem::new_string(link.expose().to_owned()));
            self.copied = true;
            cx.notify();
        }
    }

    fn issue(&mut self, attempt: u64, cx: &mut Context<Self>) {
        let Some(api) = self.api.clone() else {
            return;
        };
        let coordinator = self.coordinator.clone();
        cx.spawn(async move |this, cx| {
            let issuer = api.clone();
            let issued = cx
                .background_spawn(async move { issuer.issue(coordinator.as_deref()) })
                .await;
            _ = this.update(cx, |this, cx| this.finished(attempt, issued, api, cx));
        })
        .detach();
    }

    fn finished(
        &mut self,
        attempt: u64,
        issued: Issued,
        issuer: Arc<dyn PairingApi>,
        cx: &mut Context<Self>,
    ) {
        self.close_for_another_account(attempt, cx);
        let finished = self.machine.finished(attempt, issued);
        self.follow_up(finished, &issuer, cx);
        self.show(attempt, issuer, cx);
        cx.notify();
    }

    /// An invite that arrives after the account changed is never shown.
    fn close_for_another_account(&mut self, attempt: u64, cx: &mut Context<Self>) {
        if self.machine.is_live(attempt) && !self.machine.belongs_to(signed_in_generation()) {
            self.close(cx);
        }
    }

    fn follow_up(
        &mut self,
        finished: Finished,
        issuer: &Arc<dyn PairingApi>,
        cx: &mut Context<Self>,
    ) {
        if let Some((id, until)) = finished.cancel {
            cancel(issuer.clone(), id, until, cx);
        }
        if let Some(next) = finished.issue {
            self.issue(next, cx);
        }
    }

    /// Draws the QR code once and starts watching, when `attempt` shows its invite.
    // qual:allow(iosp) reason: "The QR code and the watchers start together, so no invite is shown unwatched."
    fn show(&mut self, attempt: u64, issuer: Arc<dyn PairingApi>, cx: &mut Context<Self>) {
        if let Some(link) = self.machine.shown_invite(attempt).and(self.machine.link()) {
            self.qr = super::phone_view::qr_image(link);
            Self::watch(attempt, issuer, cx);
        }
    }

    /// Counts down and reads the invite's status, each on its own schedule,
    /// so a slow status read never holds up the expiry.
    fn watch(attempt: u64, issuer: Arc<dyn PairingApi>, cx: &mut Context<Self>) {
        Self::count_down(attempt, cx);
        Self::poll(attempt, issuer, cx);
    }

    fn count_down(attempt: u64, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(TICK).await;
                if !matches!(this.update(cx, |this, cx| this.tick(attempt, cx)), Ok(true)) {
                    return;
                }
            }
        })
        .detach();
    }

    fn poll(attempt: u64, issuer: Arc<dyn PairingApi>, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(phone::STATUS_INTERVAL).await;
                let Ok(Some(id)) = this.read_with(cx, |this, _| this.machine.shown_invite(attempt))
                else {
                    return;
                };
                let reader = issuer.clone();
                let status = cx.background_spawn(async move { reader.status(id) }).await;
                _ = this.update(cx, |this, cx| this.apply_status(id, status, cx));
            }
        })
        .detach();
    }

    /// Advances the countdown; returns whether the attempt goes on.
    fn tick(&mut self, attempt: u64, cx: &mut Context<Self>) -> bool {
        if !self.machine.is_live(attempt) {
            return false;
        }
        if !self.machine.belongs_to(signed_in_generation()) {
            self.close(cx);
            return false;
        }
        if let Some(id) = self.machine.tick(Instant::now()) {
            self.qr = None;
            self.copied = false;
            self.confirm(id, cx);
        }
        cx.notify();
        true
    }

    /// The last status read once the countdown has ended.
    fn confirm(&mut self, id: Uuid, cx: &mut Context<Self>) {
        let Some(api) = self.api.clone() else {
            return;
        };
        cx.spawn(async move |this, cx| {
            let status = cx.background_spawn(async move { api.status(id) }).await;
            _ = this.update(cx, |this, cx| {
                this.machine.confirmed(id, status);
                this.after_status(cx);
            });
        })
        .detach();
    }

    fn apply_status(&mut self, id: Uuid, status: Status, cx: &mut Context<Self>) {
        self.machine.status(id, status);
        self.after_status(cx);
    }

    fn after_status(&mut self, cx: &mut Context<Self>) {
        if self.machine.link().is_none() {
            self.qr = None;
            self.copied = false;
        }
        if matches!(&self.machine.state, State::Paired { .. }) && !self.paired_reported {
            self.paired_reported = true;
            cx.emit(Paired);
        }
        cx.notify();
    }
}

/// Cancels an invite in the background until the API settles it, retrying
/// with backoff, and gives up once the invite would have expired anyway.
fn cancel(api: Arc<dyn PairingApi>, id: Uuid, until: Instant, cx: &mut App) {
    let executor = cx.background_executor().clone();
    cx.background_spawn(async move {
        for tries in 1.. {
            if api.cancel(id) != Cancelled::Retry {
                return;
            }
            let delay = phone::retry_delay(tries);
            if Instant::now() + delay >= until {
                return;
            }
            executor.timer(delay).await;
        }
    })
    .detach();
}

#[cfg(test)]
mod tests;
