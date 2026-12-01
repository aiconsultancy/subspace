use super::{Page, SaveFailure, complete_invite};
use crate::pairing_settings::{member_invite::Draft, retained_page};
use gpui_kit::{App, Context, Entity, IntoElement, Render, TestAppContext, Window, div};

struct Blank;

impl Render for Blank {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
    }
}

fn open_settings(window: &mut Window, cx: &mut App) -> Entity<Page> {
    retained_page(window, cx).downcast::<Page>().ok().unwrap()
}

#[gpui_kit::test]
fn member_invite_refreshes_the_reopened_window_and_keeps_its_result(cx: &mut TestAppContext) {
    let original = cx.add_window(|_, _| Blank);
    let page = original
        .update(cx, |_, window, cx| {
            let page = open_settings(window, cx);
            page.update(cx, |page, cx| {
                let mut draft = Draft::new(window, cx);
                draft.in_flight = true;
                page.new_member = Some(draft);
                page.working = true;
                page.loading = false;
            });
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

    let message = "The member was added. Create a recovery invite.";
    cx.update(|cx| {
        complete_invite(
            &page.downgrade(),
            Some(Err(SaveFailure::CheckMembers(message))),
            true,
            cx,
        );
        assert!(page.read(cx).loading);
        assert!(page.read(cx).new_member.is_none());
    });
    replacement
        .update(cx, |_, window, cx| {
            let reopened = open_settings(window, cx);
            assert_ne!(reopened.entity_id(), page.entity_id());
            assert_eq!(
                reopened.read(cx).message.as_ref().map(|m| m.text()),
                Some(message)
            );
        })
        .unwrap();
}
