//! The app's one Pair a phone or tablet attempt. It lives outside every
//! Settings page, so replacing or closing a page or window cannot lose an
//! invite: it issues the invite, counts it down, reads its status and cancels
//! it. Settings pages only render it.
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use gpui_kit::{
    App, AppContext as _, AsyncApp, ClipboardItem, Context, Entity, EventEmitter, Global, Image,
    WeakEntity,
};
use subspace_api_client::signed_in_generation;
use uuid::Uuid;

use super::phone::{self, Cancelled, Failure, Issued, Moment, PhonePairing, State, Status, Unused};
use super::phone_api::{self, Connect, PairingApi};
use super::self_invites::{Gate, Request};

const TICK: Duration = Duration::from_secs(1);

/// Reads the wall clock; tests set their own.
pub(super) type Wall = fn() -> SystemTime;

pub(super) struct PhonePairings {
    machine: PhonePairing,
    /// Every self-invite request in flight, phone or other.
    gate: Gate,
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
        gate: Gate::default(),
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
        self.gate.waits(signed_in_generation())
    }

    /// Admits a self-invite request other than a phone's for the signed-in
    /// person. Only [`self_invite`] calls it, so the slot is always freed.
    fn admit_self_invite(&mut self, cx: &mut Context<Self>) -> Option<u64> {
        let ticket = self.gate.ticket(signed_in_generation())?;
        cx.notify();
        Some(ticket)
    }

    /// Frees a request's slot and sends a phone request that was waiting.
    fn release(&mut self, request: Request, cx: &mut Context<Self>) {
        self.gate.release(request);
        self.admit_waiting(cx);
        cx.notify();
    }

    /// Sends the waiting attempt's request once its account has none in
    /// flight.
    fn admit_waiting(&mut self, cx: &mut Context<Self>) {
        let Some((attempt, account)) = self.machine.creating() else {
            return;
        };
        let request = Request::Phone(attempt);
        if !self.gate.has(request) && self.gate.admit(request, account) {
            self.issue(attempt, cx);
        }
    }

    /// Whether the gate is empty, for tests of every request path.
    #[cfg(test)]
    pub(super) fn gate_is_empty(&self) -> bool {
        self.gate.is_empty()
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

    /// Opens the screen with a new invite, managed by `coordinator` when
    /// given. A finished attempt of another account is closed first, so its
    /// leftover screen cannot block this one.
    pub(super) fn open(&mut self, coordinator: Option<String>, cx: &mut Context<Self>) {
        let account = signed_in_generation();
        self.close_other_account(account, cx);
        if self.machine.is_under_way() {
            return;
        }
        self.qr = None;
        self.copied = false;
        self.paired_reported = false;
        cx.notify();
        let Some(api) = (self.connect)() else {
            // The invite this would have replaced is cancelled all the same.
            self.close(cx);
            self.machine.fail(account, Failure::Issue);
            return;
        };
        let previous = self.api.replace(api);
        self.coordinator = coordinator;
        let Some(replaced) = self.machine.open(account) else {
            return;
        };
        if let (Some(unused), Some(issuer)) = (replaced, previous) {
            cancel(issuer, unused, cx);
        }
        self.admit_waiting(cx);
    }

    fn close_other_account(&mut self, account: Option<u64>, cx: &mut Context<Self>) {
        if self.machine.is_under_way()
            && self.machine.creating().is_none()
            && !self.machine.belongs_to(account)
        {
            self.close(cx);
        }
    }

    pub(super) fn close(&mut self, cx: &mut Context<Self>) {
        if let Some(unused) = self.machine.close()
            && let Some(api) = self.api.clone()
        {
            cancel(api, unused, cx);
        }
        self.qr = None;
        self.copied = false;
        cx.notify();
    }

    /// Closes the screen for good, returning an invite that may still be
    /// unused and the client that issued it.
    fn take_unused(&mut self, _: &mut Context<Self>) -> Option<(Arc<dyn PairingApi>, Uuid)> {
        let unused = self.machine.close()?;
        Some((self.api.clone()?, unused.id))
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
        self.gate.release(Request::Phone(attempt));
        let received = self.now(cx);
        if let Some(unused) = self.machine.finished(attempt, issued, received) {
            cancel(issuer.clone(), unused, cx);
        }
        self.admit_waiting(cx);
        self.show(attempt, issuer, cx);
        cx.notify();
    }

    /// An invite that arrives after the account changed is never shown.
    fn close_for_another_account(&mut self, attempt: u64, cx: &mut Context<Self>) {
        if self.machine.is_live(attempt) && !self.machine.belongs_to(signed_in_generation()) {
            self.close(cx);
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
/// retried with backoff until the invite's retry budget runs out on the
/// executor's monotonic clock; the wall clock plays no part, so setting it
/// forward cannot end the retries early.
fn cancel(api: Arc<dyn PairingApi>, unused: Unused, cx: &mut App) {
    let executor = cx.background_executor().clone();
    cx.background_spawn(async move {
        for tries in 1.. {
            if api.cancel(unused.id) != Cancelled::Retry {
                return;
            }
            let delay = phone::retry_delay(tries);
            if unused.until.saturating_duration_since(executor.now()) <= delay {
                return;
            }
            executor.timer(delay).await;
            if unused.until <= executor.now() {
                return;
            }
        }
    })
    .detach();
}

/// Runs `request` off the app thread in the signed-in person's one
/// self-invite slot, and frees the slot when it returns, whatever its
/// outcome. Returns `None`, without running it, while another of that
/// person's invite requests is in flight. Hold the slot only around the
/// request to the API, not around dialogs or file writes.
pub(super) async fn self_invite<R: Send + 'static>(
    pairings: &Entity<PhonePairings>,
    cx: &mut AsyncApp,
    request: impl FnOnce() -> R + Send + 'static,
) -> Option<R> {
    let ticket = pairings.update(cx, PhonePairings::admit_self_invite)?;
    let _slot = Slot {
        pairings: pairings.downgrade(),
        cx: cx.clone(),
        ticket,
    };
    Some(cx.background_spawn(async move { request() }).await)
}

/// A self-invite slot, freed when dropped: after the request returns, or
/// if the task running it is dropped first.
struct Slot {
    pairings: WeakEntity<PhonePairings>,
    cx: AsyncApp,
    ticket: u64,
}

impl Drop for Slot {
    fn drop(&mut self) {
        let ticket = self.ticket;
        _ = self.pairings.update(&mut self.cx, |pairings, cx| {
            pairings.release(Request::Other(ticket), cx);
        });
    }
}

#[cfg(test)]
mod tests;
