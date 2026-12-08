//! What a Settings page allows while a self-invite request is in flight.
use super::super::{PhonePairings, Screen, Showing};
use super::{Blank, close, open, screen, start};
use crate::pairing_settings::browser::{BrowserAction, BrowserInvite};
use crate::pairing_settings::lifecycle::SettingsView;
use crate::pairing_settings::self_invites::Request;
use crate::pairing_settings::{InviteNetwork, Page, retained_page};
use gpui_kit::{AnyView, App, Entity, TestAppContext};
use uuid::Uuid;

fn page(cx: &mut TestAppContext) -> (AnyView, Entity<Page>) {
    let window = cx.add_window(|_, _| Blank);
    window
        .update(cx, |_, window, cx| {
            let view = retained_page(window, cx);
            let page = page_of(&view, cx);
            (view, page)
        })
        .unwrap()
}

fn page_of(view: &AnyView, cx: &App) -> Entity<Page> {
    view.clone()
        .downcast::<SettingsView>()
        .ok()
        .unwrap()
        .read(cx)
        .0
        .clone()
}

#[gpui_kit::test]
fn self_invites_wait_for_a_phone_request_in_flight(cx: &mut TestAppContext) {
    let (_, pairings) = start(cx);
    let (_view, page) = page(cx);
    cx.run_until_parked();
    let waits = |cx: &mut TestAppContext| page.read_with(cx, |page, cx| page.self_invites_wait(cx));
    assert!(!waits(cx));
    open(&pairings, cx);
    close(&pairings, cx);
    assert!(waits(cx), "the closed request may still commit");
    page.update(cx, |page, _| page.selected = Some(Uuid::from_u128(9)));
    let device_waits =
        |cx: &mut TestAppContext| page.read_with(cx, |page, cx| page.device_invites_wait(cx));
    assert!(
        !device_waits(cx),
        "another member's invites are not affected"
    );
    assert!(
        waits(cx),
        "browser invites are always the signed-in person's"
    );
    page.update(cx, |page, _| page.selected = None);
    assert!(device_waits(cx));
    cx.run_until_parked();
    assert!(!waits(cx));
}

#[gpui_kit::test]
fn pairing_waits_while_any_attempt_is_under_way(cx: &mut TestAppContext) {
    let (_, pairings) = start(cx);
    let (_view, page) = page(cx);
    cx.run_until_parked();
    page.update(cx, |page, _| {
        page.loading = false;
        page.invite_network = InviteNetwork::Separate;
    });
    let can_pair = |cx: &mut TestAppContext| page.read_with(cx, |page, cx| page.can_pair_phone(cx));
    assert!(can_pair(cx));
    open(&pairings, cx);
    cx.run_until_parked();
    assert!(!can_pair(cx));
    close(&pairings, cx);
    assert!(can_pair(cx));
}

/// A page that can issue invites, as after its options loaded.
fn ready(page: &Entity<Page>, cx: &mut TestAppContext) {
    page.update(cx, |page, _| {
        page.loading = false;
        page.invite_network = InviteNetwork::Separate;
        page.browser_url = Some(url::Url::parse("https://web.example.test/pair").unwrap());
    });
}

#[gpui_kit::test]
fn browser_invites_wait_even_with_another_member_selected(cx: &mut TestAppContext) {
    let (_, pairings) = start(cx);
    let (_view, page) = page(cx);
    cx.run_until_parked();
    ready(&page, cx);
    page.update(cx, |page, _| page.selected = Some(Uuid::from_u128(9)));
    open(&pairings, cx);
    for action in [BrowserAction::Open, BrowserAction::Copy] {
        page.update(cx, |page, cx| page.pair_browser(action, cx));
        page.read_with(cx, |page, _| {
            assert!(!page.working);
            assert!(matches!(page.browser_invite, BrowserInvite::None));
        });
    }
    cx.run_until_parked();
    page.update(cx, |page, cx| page.pair_browser(BrowserAction::Copy, cx));
    assert!(
        page.read_with(cx, |page, _| page.working),
        "it starts once the phone request is done"
    );
    cx.run_until_parked();
    assert!(!page.read_with(cx, |page, _| page.working));
    assert!(
        gate_is_empty(&pairings, cx),
        "a failed browser request frees its slot"
    );
}

fn gate_is_empty(pairings: &Entity<PhonePairings>, cx: &mut TestAppContext) -> bool {
    pairings.read_with(cx, |pairings, _| pairings.gate_is_empty())
}

#[gpui_kit::test]
fn a_phone_invite_waits_for_a_workstation_invite_in_flight(cx: &mut TestAppContext) {
    let (fake, pairings) = start(cx);
    let ticket = pairings
        .update(cx, |pairings, cx| pairings.admit_self_invite(cx))
        .unwrap();
    let (_view, page) = page(cx);
    cx.run_until_parked();
    ready(&page, cx);
    assert!(
        !page.read_with(cx, |page, cx| page.can_pair_phone(cx)),
        "a reopened page offers no phone pairing while it is in flight"
    );
    open(&pairings, cx);
    cx.run_until_parked();
    assert_eq!(*fake.issued.lock().unwrap(), 0, "the phone request waits");
    assert!(matches!(screen(&pairings, cx), Some(Screen::Creating)));
    pairings.update(cx, |pairings, cx| {
        pairings.release(Request::Other(ticket), cx)
    });
    cx.run_until_parked();
    assert_eq!(*fake.issued.lock().unwrap(), 1);
    assert!(matches!(
        screen(&pairings, cx),
        Some(Screen::Showing(Showing { .. }))
    ));
    assert!(gate_is_empty(&pairings, cx));
}

#[gpui_kit::test]
fn a_workstation_invite_waits_for_a_phone_invite_in_flight(cx: &mut TestAppContext) {
    let (_, pairings) = start(cx);
    let (_view, page) = page(cx);
    cx.run_until_parked();
    ready(&page, cx);
    open(&pairings, cx);
    assert!(
        pairings
            .update(cx, |pairings, cx| pairings.admit_self_invite(cx))
            .is_none()
    );
    for create in [Page::create_invite, Page::create_sign_in_invite] {
        page.update(cx, create);
        assert!(
            !page.read_with(cx, |page, _| page.working),
            "no invite is started"
        );
    }
    assert!(!cx.did_prompt_for_new_path(), "not even the save dialog");
    cx.run_until_parked();
    assert!(gate_is_empty(&pairings, cx));
}

#[gpui_kit::test]
fn a_workstation_invite_holds_the_slot_only_for_its_request(cx: &mut TestAppContext) {
    let (_, pairings) = start(cx);
    let (_view, page) = page(cx);
    cx.run_until_parked();
    ready(&page, cx);
    page.update(cx, Page::create_invite);
    assert!(cx.did_prompt_for_new_path());
    assert!(
        gate_is_empty(&pairings, cx),
        "the save dialog holds no slot"
    );
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("device-invite");
    cx.simulate_new_path_selection(move |_| Some(path));
    cx.run_until_parked();
    // No API in tests, so the request fails; the slot is freed all the same.
    assert!(gate_is_empty(&pairings, cx));
    page.read_with(cx, |page, _| {
        assert!(!page.working);
        assert!(page.message.is_some());
    });
}
