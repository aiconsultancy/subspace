use super::{Page, SaveFailure};
use crate::pairing_settings::{
    Member, lifecycle::SettingsView, member_invite::Draft, retained_page, update_page,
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
