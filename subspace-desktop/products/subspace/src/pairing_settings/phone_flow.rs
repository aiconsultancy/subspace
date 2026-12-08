//! The app's one Pair a phone or tablet attempt. It lives outside every
//! Settings page, so replacing or closing a page or window cannot lose an
//! invite: it issues the invite, counts it down, reads its status and cancels
//! it. Settings pages only render it.
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use gpui_kit::{App, AppContext as _, ClipboardItem, Context, Entity, EventEmitter, Global, Image};
use subspace_api_client::signed_in_generation;
use uuid::Uuid;

use super::phone::{
    self, Cancelled, Failure, Finished, Issued, Moment, PhonePairing, State, Status,
};
use super::phone_api::{self, Connect, PairingApi};

const TICK: Duration = Duration::from_secs(1);

/// Reads the wall clock; tests set their own.
pub(super) type Wall = fn() -> SystemTime;

pub(super) struct PhonePairings {
    machine: PhonePairing,
    connect: Connect,
    wall: Wall,
    /// The current attempt's account, which issued its invite.
    api: Option<Arc<dyn PairingApi>>,
    coordinator: Option<String>,
    qr: Option<Arc<Image>>,
    copied: bool,
    /// Whether this attempt's pairing has been announced.
    paired_reported: bool,
}

/// What a Settings page draws. It never holds the link text.
#[derive(Clone)]
pub(super) enum Screen {
    Creating,
    Showing(Showing),
    Confirming,
    /// The last status read failed; the person can ask again.
    Unconfirmed,
    Expired,
    Paired(Option<String>),
    Failed(Failure),
}

/// A shown invite as drawn: its QR code and countdown, never the link text.
#[derive(Clone)]
pub(super) struct Showing {
    pub(super) qr: Option<Arc<Image>>,
    pub(super) seconds: u64,
    pub(super) sign_in_only: bool,
    pub(super) copied: bool,
}

/// A self-invite request admitted by the coordinator. It is not `Clone`, so
/// it ends once.
pub(super) struct SelfInvite(u64);

/// Emitted when a shown invite has paired a device.
pub(super) struct Paired;

impl EventEmitter<Paired> for PhonePairings {}

struct Coordinator(Entity<PhonePairings>);

impl Global for Coordinator {}

/// The app's coordinator, created on first use with its quit handler.
pub(super) fn coordinator(cx: &mut App) -> Entity<PhonePairings> {
    if let Some(coordinator) = cx.try_global::<Coordinator>() {
        return coordinator.0.clone();
    }
    cx.on_app_quit(cancel_on_quit).detach();
    install(phone_api::connect, SystemTime::now, cx)
}

/// Replaces the coordinator, connecting through `connect` and reading the
/// wall clock through `wall`. The monotonic clock is the executor's, as its
/// timers are.
pub(super) fn install(connect: Connect, wall: Wall, cx: &mut App) -> Entity<PhonePairings> {
    let pairings = cx.new(|_| PhonePairings {
        machine: PhonePairing::default(),
        connect,
        wall,
        api: None,
        coordinator: None,
        qr: None,
        copied: false,
        paired_reported: false,
    });
    cx.set_global(Coordinator(pairings.clone()));
    pairings
}

/// Cancels an invite that may still be unused as the app quits, with one
/// request that the app waits for only as long as it waits for any quit
/// handler. An invite this misses stays usable until it expires, within 5
/// minutes.
fn cancel_on_quit(cx: &mut App) -> impl Future<Output = ()> + use<> {
    let pairings = cx
        .try_global::<Coordinator>()
        .map(|coordinator| coordinator.0.clone());
    let unused = pairings.and_then(|pairings| pairings.update(cx, PhonePairings::take_unused));
    let request = unused.map(|(api, id)| {
        cx.background_spawn(async move {
            _ = api.cancel(id);
        })
    });
    async move {
        if let Some(request) = request {
            request.await;
        }
    }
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
    /// The screen for the signed-in account, if it has one open. An invite
    /// past its deadline is never drawn, even before the next tick, such as
    /// just after the Mac wakes.
    pub(super) fn screen(&self, cx: &App) -> Option<Screen> {
        if !self.machine.belongs_to(signed_in_generation()) {
            return None;
        }
        let now = self.now(cx);
        Some(match &self.machine.state {
            State::Closed => return None,
            State::Creating => Screen::Creating,
            State::Showing(_) if self.machine.link(now).is_none() => Screen::Confirming,
            State::Showing(shown) => Screen::Showing(Showing {
                qr: self.qr.clone(),
                seconds: self.machine.remaining_seconds(now).unwrap_or_default(),
                sign_in_only: shown.sign_in_only,
                copied: self.copied,
            }),
            State::Confirming(_) => Screen::Confirming,
            State::Unconfirmed(_) => Screen::Unconfirmed,
            State::Expired(_) => Screen::Expired,
            State::Paired { label } => Screen::Paired(label.clone()),
            State::Failed(failure) => Screen::Failed(*failure),
        })
    }

    /// Puts the screen in `state` for render tests.
    #[cfg(test)]
    pub(super) fn set_state(&mut self, state: State, cx: &mut Context<Self>) {
        self.machine.state = state;
        let now = self.now(cx);
        self.qr = self.machine.link(now).and_then(super::phone_view::qr_image);
        cx.notify();
    }

    /// Whether a new invite for the signed-in person must wait for a
    /// request of that person's in flight; see the gate in `phone`.
    pub(super) fn self_invites_wait(&self) -> bool {
        self.machine.waits(signed_in_generation())
    }

    /// Admits a self-invite request other than a phone's for the signed-in
    /// person, unless one is in flight. The caller must end it with
    /// [`Self::end_self_invite`] whatever the request's outcome.
    pub(super) fn begin_self_invite(&mut self, cx: &mut Context<Self>) -> Option<SelfInvite> {
        let ticket = self.machine.begin_other(signed_in_generation())?;
        cx.notify();
        Some(SelfInvite(ticket))
    }

    /// Ends a self-invite request, letting a waiting phone invite go.
    pub(super) fn end_self_invite(&mut self, request: SelfInvite, cx: &mut Context<Self>) {
        if let Some(attempt) = self.machine.end_other(request.0) {
            self.issue(attempt, cx);
        }
        cx.notify();
    }

    /// Whether an attempt, of any account, is under way.
    pub(super) fn is_under_way(&self) -> bool {
        self.machine.is_under_way()
    }

    fn now(&self, cx: &App) -> Moment {
        Moment {
            instant: cx.background_executor().now(),
            wall: (self.wall)(),
        }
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
        if let Some(id) = self.machine.close()
            && let Some(api) = self.api.clone()
        {
            cancel(api, id, cx);
        }
        self.qr = None;
        self.copied = false;
        cx.notify();
    }

    /// Closes the screen for good, returning an invite that may still be
    /// unused and the client that issued it.
    fn take_unused(&mut self, _: &mut Context<Self>) -> Option<(Arc<dyn PairingApi>, Uuid)> {
        let id = self.machine.close()?;
        Some((self.api.clone()?, id))
    }

    /// Copies the link, after checking both clocks: an invite past its
    /// deadline is never copied, even before the countdown has noticed.
    pub(super) fn copy(&mut self, cx: &mut Context<Self>) {
        if !self.machine.belongs_to(signed_in_generation()) {
            return;
        }
        self.end_countdown(cx);
        let now = self.now(cx);
        if let Some(link) = self.machine.link(now) {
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
        let received = self.now(cx);
        let finished = self.machine.finished(attempt, issued, received);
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
        if let Some(id) = finished.cancel {
            cancel(issuer.clone(), id, cx);
        }
        if let Some(next) = finished.issue {
            self.issue(next, cx);
        }
    }

    /// Draws the QR code once and starts watching, when `attempt` shows its invite.
    // qual:allow(iosp) reason: "The QR code and the watchers start together, so no invite is shown unwatched."
    fn show(&mut self, attempt: u64, issuer: Arc<dyn PairingApi>, cx: &mut Context<Self>) {
        if self.machine.shown_invite(attempt).is_some() {
            let now = self.now(cx);
            self.qr = self.machine.link(now).and_then(super::phone_view::qr_image);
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

    /// Advances the countdown; returns whether it goes on, which it does
    /// only while the invite is shown or being confirmed.
    fn tick(&mut self, attempt: u64, cx: &mut Context<Self>) -> bool {
        if !self.machine.is_counting(attempt) {
            return false;
        }
        if !self.machine.belongs_to(signed_in_generation()) {
            self.close(cx);
            return false;
        }
        self.end_countdown(cx);
        cx.notify();
        true
    }

    /// Ends the countdown once either clock passes its deadline, and asks
    /// the API once more whether the invite was used.
    fn end_countdown(&mut self, cx: &mut Context<Self>) {
        let now = self.now(cx);
        if let Some(id) = self.machine.tick(now) {
            self.qr = None;
            self.copied = false;
            self.confirm(id, cx);
        }
    }

    /// Reads the status again after the last read failed.
    pub(super) fn recheck(&mut self, cx: &mut Context<Self>) {
        if let Some(id) = self.machine.recheck() {
            self.confirm(id, cx);
        }
        cx.notify();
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
        let now = self.now(cx);
        if self.machine.link(now).is_none() {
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

/// Cancels an invite in the background until the API settles it: cancelled,
/// used, expired (409) or unknown (404). Network and server failures are
/// retried with backoff, whatever this device's clock says, since only the
/// API knows whether the invite is still usable.
fn cancel(api: Arc<dyn PairingApi>, id: Uuid, cx: &mut App) {
    let executor = cx.background_executor().clone();
    cx.background_spawn(async move {
        for tries in 1.. {
            if api.cancel(id) != Cancelled::Retry {
                return;
            }
            executor.timer(phone::retry_delay(tries)).await;
        }
    })
    .detach();
}

#[cfg(test)]
mod tests;
