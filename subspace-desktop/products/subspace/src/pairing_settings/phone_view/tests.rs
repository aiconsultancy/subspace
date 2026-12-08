use super::qr_image;
use crate::pairing_settings::phone::{Deadline, Failure, LIFETIME, Moment, Shown, State};
use crate::pairing_settings::phone_flow::install;
use crate::pairing_settings::{phone_api::PairingApi, retained_page};
use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{AnyView, Context, IntoElement, Render, TestAppContext, VisualTestContext, Window};
use std::sync::Arc;
use std::time::{Instant, SystemTime};
use subspace_api_client::pairing_link::MAX_LINK_BYTES;
use subspace_framework::core::Secret;
use uuid::Uuid;

struct Settings(AnyView);

impl Render for Settings {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        self.0.clone()
    }
}

fn no_api() -> Option<Arc<dyn PairingApi>> {
    None
}

fn drawn(cx: &mut VisualTestContext, id: &'static str) -> bool {
    cx.update(|window, _| window.try_find(id).is_some())
}

const QR: &str = "phone-pairing-qr";
const COPY: &str = "copy-phone-link";
const RENEW: &str = "renew-phone-invite";
const CHECK: &str = "check-phone-invite";

/// Each state with the controls it draws and those it must not.
fn states() -> [(State, &'static [&'static str], &'static [&'static str]); 7] {
    let shown = Shown {
        id: Uuid::from_u128(1),
        link: Secret::new(format!("subspace://pair#v=1&invite={}", "A".repeat(300))),
        deadline: Deadline::after(
            Moment {
                instant: Instant::now(),
                wall: SystemTime::now(),
            },
            LIFETIME,
        ),
        sign_in_only: true,
    };
    let paired = State::Paired {
        label: Some("Fixture phone".into()),
    };
    [
        (State::Creating, &[], &[QR, COPY, RENEW, CHECK]),
        (State::Showing(shown), &[QR, COPY], &[RENEW]),
        (State::Confirming(Uuid::from_u128(1)), &[], &[QR, COPY]),
        (
            State::Unconfirmed(Uuid::from_u128(1)),
            &[CHECK, RENEW],
            &[QR, COPY],
        ),
        (
            State::Expired(Some(Uuid::from_u128(1))),
            &[RENEW],
            &[QR, COPY, CHECK],
        ),
        (paired, &[], &[RENEW, QR]),
        (State::Failed(Failure::Issue), &[RENEW], &[QR]),
    ]
}

#[gpui_kit::test]
fn each_state_draws_its_controls(cx: &mut TestAppContext) {
    cx.update(gpui_kit::init);
    let pairings = cx.update(|cx| install(no_api, SystemTime::now, cx));
    let (_, cx) = cx.add_window_view(|window, cx| Settings(retained_page(window, cx)));
    for (state, present, absent) in states() {
        pairings.update(cx, |pairings, cx| pairings.set_state(state, cx));
        cx.run_until_parked();
        cx.update(|window, cx| window.render_frame(cx));
        assert!(drawn(cx, "phone-pairing"));
        assert!(drawn(cx, "close-phone-pairing"));
        assert!(
            !drawn(cx, "pair-phone-or-tablet"),
            "the screen replaces the list"
        );
        for id in present {
            assert!(drawn(cx, id), "{id} is drawn");
        }
        for id in absent {
            assert!(!drawn(cx, id), "{id} is not drawn");
        }
    }
}

#[test]
fn the_longest_link_still_makes_a_qr_code() {
    let prefix = "subspace://pair#v=1&invite=";
    let link = format!("{prefix}{}", "A".repeat(MAX_LINK_BYTES - prefix.len()));
    assert_eq!(link.len(), MAX_LINK_BYTES);
    assert!(qr_image(&Secret::new(link)).is_some());
}
