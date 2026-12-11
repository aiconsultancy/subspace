use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{AppContext as _, Entity, TestAppContext, VisualTestContext};

use super::{MentionCompletion, MentionPeople, Person};
use crate::composer::{Composer, ComposerEvent};

fn markup(person: &Person) -> String {
    format!("<@{}> ", person.id)
}

fn open(
    cx: &mut TestAppContext,
) -> (
    Entity<MentionCompletion>,
    Entity<Composer>,
    &mut VisualTestContext,
) {
    cx.update(gpui_kit::init);
    cx.update(crate::bind_keys);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let composer = cx.new(|cx| {
            let mut composer = Composer::new("Comment", "Write", window, cx);
            composer.set_retained(true, cx);
            composer
        });
        let people = cx.new(|cx| {
            let mut people = MentionPeople::default();
            let read = Arc::new(|| {
                Some(vec![
                    Person::new("user-sam", "Sam Fixture", false),
                    Person::new("user-ada", "Ada Example", false),
                    Person::new("agent-1", "Review agent", true),
                ])
            });
            people.set_source("project", read, cx);
            people
        });
        MentionCompletion::new(composer, people, markup, window, cx)
    });
    let composer = cx.update(|_, cx| view.read(cx).composer().clone());
    cx.update(|window, cx| {
        composer.update(cx, |composer, cx| composer.focus(window, cx));
        window.render_frame(cx);
    });
    (view, composer, cx)
}

fn shown(view: &Entity<MentionCompletion>, cx: &mut VisualTestContext) -> Vec<String> {
    cx.update(|_, cx| view.read(cx).shown().map(str::to_owned).collect())
}

fn type_text(text: &str, cx: &mut VisualTestContext) {
    cx.update(|window, cx| {
        window.input(text, cx);
        window.render_frame(cx);
    });
    cx.run_until_parked();
    cx.update(|window, cx| window.render_frame(cx));
}

#[gpui_kit::test]
fn typing_at_lists_people_and_enter_inserts_the_owner_s_markup(cx: &mut TestAppContext) {
    let (view, composer, cx) = open(cx);
    type_text("Thanks @sa", cx);
    assert_eq!(shown(&view, cx), ["Sam Fixture"]);
    cx.update(|window, cx| window.press("enter", cx));
    cx.run_until_parked();
    let text = cx.update(|_, cx| composer.read(cx).text(cx));
    assert_eq!(text, "Thanks <@user-sam> ");
    assert!(!cx.update(|_, cx| view.read(cx).is_open()));
}

#[gpui_kit::test]
fn escape_closes_only_the_list_and_keeps_the_text(cx: &mut TestAppContext) {
    let (view, composer, cx) = open(cx);
    let events = Rc::new(RefCell::new(Vec::new()));
    let seen = events.clone();
    let _subscription = cx.update(|_, cx| {
        cx.subscribe(&composer, move |_, event: &ComposerEvent, _| {
            seen.borrow_mut().push(event.clone());
        })
    });
    type_text("Ask @", cx);
    assert_eq!(
        shown(&view, cx),
        ["Ada Example", "Review agent", "Sam Fixture"]
    );
    cx.update(|window, cx| window.press("escape", cx));
    cx.run_until_parked();
    assert!(!cx.update(|_, cx| view.read(cx).is_open()));
    assert!(events.borrow().is_empty(), "the composer stays open");
    assert_eq!(cx.update(|_, cx| composer.read(cx).text(cx)), "Ask @");
    type_text("ad", cx);
    assert_eq!(shown(&view, cx), ["Ada Example"], "typing reopens the list");
}

#[gpui_kit::test]
fn down_moves_the_highlight_before_tab_chooses(cx: &mut TestAppContext) {
    let (view, composer, cx) = open(cx);
    type_text("@", cx);
    cx.update(|window, cx| {
        window.press("down", cx);
        window.press("tab", cx);
    });
    cx.run_until_parked();
    assert_eq!(cx.update(|_, cx| composer.read(cx).text(cx)), "<@agent-1> ");
    assert!(shown(&view, cx).is_empty());
}
