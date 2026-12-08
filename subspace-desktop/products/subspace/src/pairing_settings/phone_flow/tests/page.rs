//! What a Settings page allows while a phone invite is under way.
use super::{Blank, close, open, start};
use crate::pairing_settings::lifecycle::SettingsView;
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
    assert!(!waits(cx), "another member's invites are not affected");
    page.update(cx, |page, _| page.selected = None);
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
