//! Marks, the offer for a selection and Find in page on the same text.

use std::{cell::RefCell, rc::Rc};

use gpui_kit::base::{CaretAffinity, TextSelectionLayer, TextViewState};
use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{
    App, Context, Entity, FocusHandle, Focusable, InteractiveElement as _, IntoElement, Modifiers,
    MouseButton, ParentElement as _, Pixels, Point, Render, ScrollHandle,
    StatefulInteractiveElement as _, Styled as _, TestAppContext, TestSupportExt as _,
    VisualTestContext, WeakEntity, Window, div, point, px,
};

use super::{Mark, Passages, Reveal};
use crate::find_in_page::{FindInPage, test_support::mount_with};
use crate::rich::{prepare_markdown_safe, rich_text_prevalidated};

const TEXT: &str = "The **lane** closes at noon.\n\nPlot around ![map](https://x.example/a.png) \
                    it, or cross the lane on purpose.";

#[derive(Default)]
struct Heard {
    text: Option<WeakEntity<TextViewState>>,
    pressed: Vec<usize>,
    /// The Markdown that each comment asked for was about.
    comments: Vec<Option<String>>,
}

struct Page {
    focus: FocusHandle,
    source: String,
    marks: Vec<Mark>,
    reveal: Reveal,
    scroll: ScrollHandle,
    heard: Rc<RefCell<Heard>>,
}

impl Focusable for Page {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl Render for Page {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let (native, pressed, asked) = (self.heard.clone(), self.heard.clone(), self.heard.clone());
        let source = self.source.clone();
        let passages = Passages::default()
            .marks(self.marks.clone(), move |index, _, _| {
                pressed.borrow_mut().pressed.push(index);
            })
            .offer(move |passage, _, _| {
                let quote = passage.map(|range| source[range].to_owned());
                div()
                    .id("comment")
                    .test_support()
                    .child("Comment")
                    .on_click(move |_, _, _| asked.borrow_mut().comments.push(quote.clone()))
                    .into_any_element()
            })
            .reveal(&self.reveal);
        let text = rich_text_prevalidated("page-text", prepare_markdown_safe(&self.source))
            .native(move |view, context| {
                native.borrow_mut().text = Some(context.state.clone());
                view
            })
            .passages(passages);
        let page = div()
            .id("page-scroll")
            .w(px(600.))
            .h(px(200.))
            .overflow_y_scroll()
            .track_scroll(&self.scroll)
            .child(text);
        div()
            .track_focus(&self.focus)
            .size_full()
            .child(TextSelectionLayer)
            .child(crate::find_in_page::scroll(self.scroll.clone(), page))
    }
}

struct Fixture {
    find: Entity<FindInPage>,
    page: Entity<Page>,
    heard: Rc<RefCell<Heard>>,
}

/// A page with `source`, in which every one of `marked` is a passage.
fn open<'a>(
    source: &str,
    marked: &[&str],
    cx: &'a mut TestAppContext,
) -> (Fixture, &'a mut VisualTestContext) {
    let marks = marked.iter().map(|part| mark(source, part)).collect();
    let heard = Rc::<RefCell<Heard>>::default();
    let page = Rc::new(RefCell::new(None));
    let (opened, hears) = (page.clone(), heard.clone());
    let (find, cx) = mount_with(cx, move |cx| {
        opened.replace(Some(cx.entity()));
        Page {
            focus: cx.focus_handle(),
            source: source.to_owned(),
            marks,
            reveal: Reveal::default(),
            scroll: ScrollHandle::new(),
            heard: hears,
        }
    });
    let page = page.take().expect("the page is open");
    draw(cx);
    (Fixture { find, page, heard }, cx)
}

fn mark(source: &str, part: &str) -> Mark {
    let start = source.find(part).expect("the part is in the text");
    Mark {
        passage: start..start + part.len(),
        active: false,
    }
}

fn draw(cx: &mut VisualTestContext) {
    const LAYOUT_FRAMES: usize = 3;
    for _ in 0..LAYOUT_FRAMES {
        cx.run_until_parked();
        cx.update(|window, cx| window.render_frame(cx));
    }
    cx.run_until_parked();
}

impl Fixture {
    fn text(&self) -> Entity<TextViewState> {
        let heard = self.heard.borrow();
        let text = heard.text.as_ref().and_then(WeakEntity::upgrade);
        text.expect("the text is drawn")
    }

    /// The middle of the line at the first `part` of the Markdown that is
    /// drawn, just inside it.
    fn before(&self, part: &str, cx: &mut VisualTestContext) -> Point<Pixels> {
        self.place(part, 0, CaretAffinity::default(), 1., cx)
    }

    fn after(&self, part: &str, cx: &mut VisualTestContext) -> Point<Pixels> {
        self.place(part, part.len(), CaretAffinity::Upstream, 0., cx)
    }

    fn place(
        &self,
        part: &str,
        offset: usize,
        affinity: CaretAffinity,
        inside: f32,
        cx: &mut VisualTestContext,
    ) -> Point<Pixels> {
        self.text().read_with(cx, |text, _| {
            let start = text.rendered_text().source().find(part).unwrap();
            let caret = text.bounds_for_source_offset(start + offset, affinity);
            let caret = caret.expect("the place shows");
            point(caret.left() + px(inside), caret.center().y)
        })
    }

    fn select(&self, from: &str, to: &str, cx: &mut VisualTestContext) {
        let (start, end) = (self.before(from, cx), self.after(to, cx));
        drag(start, end, cx);
    }

    /// What is painted behind the text, by the words it is behind.
    fn painted(&self, cx: &mut VisualTestContext) -> Vec<(String, f32)> {
        let text = self.text();
        self.find.read_with(cx, |find, cx| {
            let text = text.read(cx).rendered_text();
            let mut painted = find.session.read(cx).painted(&"page-text".into());
            painted.sort_by_key(|(range, _)| range.start);
            painted
                .into_iter()
                .map(|(range, color)| (text.as_str()[range].to_owned(), color.a))
                .collect()
        })
    }
}

fn drag(start: Point<Pixels>, end: Point<Pixels>, cx: &mut VisualTestContext) {
    let none = Modifiers::default();
    cx.simulate_mouse_down(start, MouseButton::Left, none);
    draw(cx);
    cx.simulate_mouse_move(end, Some(MouseButton::Left), none);
    draw(cx);
    cx.simulate_mouse_up(end, MouseButton::Left, none);
    draw(cx);
}

fn words(painted: &[(String, f32)]) -> Vec<&str> {
    painted.iter().map(|(words, _)| words.as_str()).collect()
}

fn find(query: &str, cx: &mut VisualTestContext) {
    cx.update(|window, cx| window.press(crate::secondary!("f"), cx));
    cx.run_until_parked();
    cx.update(|window, cx| window.input(query, cx));
    draw(cx);
}

#[gpui_kit::test]
fn marks_show_the_words_of_their_passages(cx: &mut TestAppContext) {
    let marked = ["**lane** closes", "![map](https://x.example/a.png) it"];
    let (fixture, cx) = open(TEXT, &marked, cx);
    let painted = fixture.painted(cx);
    assert_eq!(words(&painted), ["lane closes", "[map ↗] it"]);
    fixture.page.update(cx, |page, cx| {
        page.marks.truncate(1);
        page.marks[0].active = true;
        cx.notify();
    });
    draw(cx);
    let active = fixture.painted(cx);
    assert_eq!(words(&active), ["lane closes"]);
    assert!(active[0].1 > painted[0].1, "the active mark stands out");
}

#[gpui_kit::test]
fn find_paints_and_steps_as_it_does_without_marks(cx: &mut TestAppContext) {
    let (plain, cx) = open(TEXT, &[], cx);
    find("lane", cx);
    let without = plain.painted(cx);
    assert_eq!(words(&without), ["lane", "lane"]);
    let cx = &mut cx.cx;

    let marked = ["The **lane** closes", "cross the lane"];
    let (fixture, cx) = open(TEXT, &marked, cx);
    let marks = fixture.painted(cx);
    find("lane", cx);
    let with = fixture.painted(cx);
    assert_eq!(
        words(&with),
        ["The ", "lane", " closes", "cross the ", "lane"]
    );
    assert_eq!([&with[1], &with[4]], [&without[0], &without[1]]);

    cx.update(|window, cx| window.press("enter", cx));
    draw(cx);
    let position = |cx: &mut VisualTestContext| {
        let find = &fixture.find;
        find.read_with(cx, |find, cx| find.session.read(cx).cursor.position())
    };
    assert_eq!(position(cx), (2, 2));
    let stepped = fixture.painted(cx);
    assert_eq!([stepped[1].1, stepped[4].1], [without[1].1, without[0].1]);

    cx.update(|window, cx| window.press("escape", cx));
    draw(cx);
    assert_eq!(fixture.painted(cx), marks, "the marks stay");
}

#[gpui_kit::test]
fn marks_that_change_while_find_is_open_keep_the_matches(cx: &mut TestAppContext) {
    let (fixture, cx) = open(TEXT, &[], cx);
    find("lane", cx);
    fixture.page.update(cx, |page, cx| {
        page.marks = vec![mark(TEXT, "lane** closes")];
        cx.notify();
    });
    draw(cx);
    assert_eq!(words(&fixture.painted(cx)), ["lane", " closes", "lane"]);
}

#[gpui_kit::test]
fn a_press_on_a_mark_is_heard_and_one_beside_it_is_not(cx: &mut TestAppContext) {
    let marked = ["closes at noon.", "at noon", "on purpose."];
    let (fixture, cx) = open(TEXT, &marked, cx);
    let press = |place, cx: &mut VisualTestContext| {
        cx.simulate_click(place, Modifiers::default());
        draw(cx);
        std::mem::take(&mut fixture.heard.borrow_mut().pressed)
    };
    let (closes, noon) = (fixture.before("closes", cx), fixture.before("noon", cx));
    assert_eq!(press(closes, cx), [0]);
    assert_eq!(press(noon, cx), [1], "the last of two");
    assert!(press(fixture.before("The", cx), cx).is_empty());
    let end = fixture.after("noon.", cx);
    assert!(press(end + point(px(200.), px(0.)), cx).is_empty());

    fixture.select("closes", "at noon", cx);
    let heard = fixture.heard.borrow();
    assert!(heard.pressed.is_empty(), "that selects text");
}

#[gpui_kit::test]
fn selected_text_offers_a_comment_on_its_exact_markdown(cx: &mut TestAppContext) {
    let (fixture, cx) = open(TEXT, &[], cx);
    let offered =
        |cx: &mut VisualTestContext| cx.update(|window, _| window.try_find("comment").is_some());
    assert!(!offered(cx));
    fixture.select("The", " it,", cx);
    assert!(offered(cx));
    cx.update(|window, cx| window.click("comment", cx));
    draw(cx);
    let through = TEXT.find(" or cross").unwrap();
    assert_eq!(
        fixture.heard.borrow().comments,
        [Some(TEXT[..through].to_owned())]
    );
    assert!(offered(cx), "its owner clears the selection");
    let elsewhere = fixture.before("cross", cx);
    cx.simulate_click(elsewhere, Modifiers::default());
    draw(cx);
    assert!(!offered(cx));
}

#[gpui_kit::test]
fn a_selection_without_a_place_in_the_markdown_has_no_passage(cx: &mut TestAppContext) {
    let (fixture, cx) = open(TEXT, &[], cx);
    fixture.select("Plot", "\\[map", cx);
    cx.update(|window, cx| window.click("comment", cx));
    assert_eq!(fixture.heard.borrow().comments, [None]);
}

#[gpui_kit::test]
fn a_passage_scrolls_into_view_once(cx: &mut TestAppContext) {
    let source = format!("{}The end.", "A line of text.\n\n".repeat(40));
    let (fixture, cx) = open(&source, &[], cx);
    let scroll = fixture.page.read_with(cx, |page, _| page.scroll.clone());
    assert_eq!(scroll.offset().y, px(0.));
    fixture.page.update(cx, |page, cx| {
        page.reveal.passage(mark(&source, "The end").passage);
        cx.notify();
    });
    draw(cx);
    assert!(scroll.offset().y < px(0.));
    scroll.set_offset(point(px(0.), px(0.)));
    fixture.page.update(cx, |_, cx| cx.notify());
    draw(cx);
    assert_eq!(scroll.offset().y, px(0.), "it does not go back there");
}

#[gpui_kit::test]
fn the_comment_offer_leaves_with_the_selection(cx: &mut TestAppContext) {
    let source = format!("{TEXT}\n\n{}", "A line of text.\n\n".repeat(40));
    let (fixture, cx) = open(&source, &[], cx);
    fixture.select("The", " it,", cx);
    let offered =
        |cx: &mut VisualTestContext| cx.update(|window, _| window.try_find("comment").is_some());
    assert!(offered(cx));
    fixture.page.update(cx, |page, cx| {
        page.scroll.scroll_to_bottom();
        cx.notify();
    });
    draw(cx);
    assert!(!offered(cx));
}
