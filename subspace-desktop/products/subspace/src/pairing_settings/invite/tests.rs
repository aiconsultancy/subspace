use super::{Page, SaveFailure};
use crate::pairing_settings::{
    Member, lifecycle::SettingsView, member_invite::Draft, phone, retained_page, update_page,
};
use gpui_kit::{App, Context, Entity, IntoElement, Render, TestAppContext, Window, div};
use uuid::Uuid;

struct Blank;

impl Render for Blank {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
    }
}

fn open_settings(window: &mut Window, cx: &mut App) -> Entity<Page> {
    page_of(&retained_page(window, cx), cx)
}

fn page_of(view: &gpui_kit::AnyView, cx: &App) -> Entity<Page> {
    view.clone()
        .downcast::<SettingsView>()
        .ok()
        .unwrap()
        .read(cx)
        .0
        .clone()
}

fn start_invite(window: &mut Window, cx: &mut App) -> Entity<Page> {
    let page = open_settings(window, cx);
    page.update(cx, |page, cx| {
        let mut draft = Draft::new(window, cx);
        draft.in_flight = true;
        page.new_member = Some(draft);
        page.working = true;
        page.loading = false;
    });
    page
}

#[gpui_kit::test]
fn member_invite_refreshes_the_reopened_window_and_keeps_its_result(cx: &mut TestAppContext) {
    let original = cx.add_window(|_, _| Blank);
    let page = original
        .update(cx, |_, window, cx| {
            let page = start_invite(window, cx);
            window.remove_window();
            page
        })
        .unwrap();

    let replacement = cx.add_window(|_, _| Blank);
    replacement
        .update(cx, |_, window, cx| {
            let reopened = open_settings(window, cx);
            assert_eq!(reopened.entity_id(), page.entity_id());
            assert_eq!(reopened.read(cx).window, window.window_handle());
            assert!(!reopened.read(cx).loading);
        })
        .unwrap();

    let message = "The member was added. The invite could not be saved.";
    let invited = Uuid::from_u128(2);
    let namesakes = [Uuid::from_u128(1), invited].map(|id| Member {
        id: Some(id),
        name: "Example Member".into(),
    });
    cx.update(|cx| {
        page.update(cx, |page, cx| {
            page.finish_invite(
                Some(Err(SaveFailure::RecoverMember(invited, message))),
                true,
                cx,
            );
        });
        assert!(page.read(cx).loading);
        assert!(page.read(cx).new_member.is_none());
        update_page(
            &page.downgrade(),
            replacement.into(),
            cx,
            |page, window, cx| {
                page.set_member_choices(namesakes.into(), window, cx);
                page.loading = false;
            },
        );
        assert!(!page.read(cx).loading);
        assert_eq!(page.read(cx).selected, Some(invited));
    });
    replacement
        .update(cx, |_, window, cx| {
            let reopened = open_settings(window, cx);
            assert_ne!(reopened.entity_id(), page.entity_id());
            assert_eq!(reopened.read(cx).selected, Some(invited));
            assert_eq!(
                reopened.read(cx).message.as_ref().map(|m| m.text()),
                Some(message)
            );
        })
        .unwrap();
}

#[gpui_kit::test]
fn closing_settings_closes_phone_pairing(cx: &mut TestAppContext) {
    let window = cx.add_window(|_, _| Blank);
    let (view, page) = window
        .update(cx, |_, window, cx| {
            let view = retained_page(window, cx);
            let page = page_of(&view, cx);
            page.update(cx, |page, _| {
                let attempt = page.phone.open().unwrap();
                let shown = phone::Shown {
                    id: Uuid::from_u128(5),
                    link: subspace_framework::core::Secret::new("subspace://pair#v=1"),
                    expires_at: phone::unix_now() + 300,
                    sign_in_only: false,
                };
                assert!(page.phone.created(attempt, Ok(shown)).is_none());
            });
            (view, page)
        })
        .unwrap();
    cx.update(|cx| assert!(page.read(cx).phone.link().is_some()));
    drop(view);
    cx.run_until_parked();
    cx.update(|cx| {
        assert!(matches!(page.read(cx).phone.state(), phone::State::Closed));
    });
}
