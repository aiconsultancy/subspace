use gpui_kit::component::v_flex;
use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{
    Context, IntoElement, ParentElement as _, Render, Styled as _, TestAppContext, Window, div, px,
};

use super::{CommentFacts, CommentRow, byline_notes, thread};
use crate::Tokens;

/// A root comment, an edited reply and a deleted reply.
struct Discussion;

impl Render for Discussion {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let tokens = Tokens::one_dark();
        let root = CommentRow::new(
            "talk",
            "root",
            CommentFacts {
                author: "Ada Example".into(),
                notes: "10:00".into(),
                ..CommentFacts::default()
            },
        )
        .child(div().child("Should the queue have an owner?"))
        .render(&tokens);
        let reply = CommentRow::new(
            "talk",
            "reply",
            CommentFacts {
                author: "Sam Fixture".into(),
                notes: "10:05".into(),
                edited: true,
                nested: true,
                ..CommentFacts::default()
            },
        )
        .child(div().child("Yes, one a week."))
        .render(&tokens);
        let gone = CommentFacts {
            deleted: true,
            nested: true,
            ..CommentFacts::default()
        };
        let gone = CommentRow::new("talk", "gone", gone).render(&tokens);
        v_flex().w(px(480.)).child(thread(root, [reply, gone]))
    }
}

#[gpui_kit::test]
fn replies_sit_under_their_root_and_a_deleted_one_leaves_a_tombstone(cx: &mut TestAppContext) {
    let (_, cx) = cx.add_window_view(|_, _| Discussion);
    cx.update(|window, cx| {
        window.render_frame(cx);
        let root = window.find("talk-comment:root").bounds();
        let reply = window.find("talk-comment:reply").bounds();
        let tombstone = window.find("talk-tombstone:gone").bounds();
        assert!(reply.origin.x > root.origin.x, "a reply is indented");
        assert!(reply.origin.y > root.origin.y + root.size.height);
        assert!(tombstone.origin.y > reply.origin.y + reply.size.height);
        assert!(window.try_find("talk-comment:gone").is_none());
        assert!(window.try_find("talk-author:gone").is_none());
        assert!(window.try_find("talk-time:root").is_some());
    });
}

#[test]
fn the_byline_notes_an_edit_after_the_time() {
    assert_eq!(byline_notes("10:05", true), "10:05 · Edited");
    assert_eq!(byline_notes("", true), "Edited");
    assert_eq!(byline_notes("10:05", false), "10:05");
}
