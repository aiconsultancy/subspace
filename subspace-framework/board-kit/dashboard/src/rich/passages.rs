//! Passages of a text: those that its owner marks, and the one that a person
//! selects. Every range is of the Markdown that was given to
//! [`super::prepare_markdown_safe`].

use std::{cell::RefCell, ops::Range, rc::Rc};

use gpui_kit::base::{CaretAffinity, ElementExt as _, TextViewState};
use gpui_kit::{
    AnyElement, App, Bounds, ClickEvent, Div, ElementId, Entity, Hsla, InteractiveElement as _,
    IntoElement, ParentElement as _, Pixels, Point, SharedString, Stateful,
    StatefulInteractiveElement as _, Styled as _, Window, canvas, div,
};

use super::source_map::SourceMap;
use crate::Tokens;

const MARK_HIT_RADIUS: f32 = 0.5;
const MARK_OPACITY: f32 = 0.25;
const ACTIVE_MARK_OPACITY: f32 = 0.55;

/// A passage that the owner of a text marks in it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Mark {
    pub passage: Range<usize>,
    /// Stands out from the other marks.
    pub active: bool,
}

/// The passage that a text is to scroll to, once. It waits until the text
/// draws the Markdown that the passage is of.
#[derive(Clone, Default)]
pub struct Reveal(Rc<RefCell<Option<Range<usize>>>>);

impl Reveal {
    pub fn passage(&self, passage: Range<usize>) {
        self.0.replace(Some(passage));
    }
}

type OnMark = Rc<dyn Fn(usize, &mut Window, &mut App)>;
type Offer = Box<dyn FnOnce(Option<Range<usize>>, &mut Window, &mut App) -> AnyElement>;

/// What the owner of a text does with its passages. See
/// [`RichText::passages`](super::RichText::passages).
#[derive(Default)]
pub struct Passages {
    marks: Vec<Mark>,
    on_mark: Option<OnMark>,
    offer: Option<Offer>,
    reveal: Reveal,
}

impl Passages {
    /// Marks passages. `on_mark` hears the index of the one that is pressed,
    /// the last where several meet.
    pub fn marks(
        mut self,
        marks: Vec<Mark>,
        on_mark: impl Fn(usize, &mut Window, &mut App) + 'static,
    ) -> Self {
        self.marks = marks;
        self.on_mark = Some(Rc::new(on_mark));
        self
    }

    /// Shows what `offer` gives under the text that a person has selected. It
    /// gets the passage, or `None` where the selection has no exact place in
    /// the Markdown.
    pub fn offer(
        mut self,
        offer: impl FnOnce(Option<Range<usize>>, &mut Window, &mut App) -> AnyElement + 'static,
    ) -> Self {
        self.offer = Some(Box::new(offer));
        self
    }

    pub fn reveal(mut self, reveal: &Reveal) -> Self {
        self.reveal = reveal.clone();
        self
    }
}

/// What the text said of its passages when it was last painted.
#[derive(Default)]
struct Painted {
    selected: Option<Selected>,
    over_mark: bool,
}

#[derive(Clone, PartialEq)]
struct Selected {
    passage: Option<Range<usize>>,
    /// Under its end, from the corner of the text.
    under: Option<Point<Pixels>>,
}

/// A selection belongs to this native view and this exact source.
pub(super) struct MappedText {
    pub(super) state: Entity<TextViewState>,
    pub(super) source: SharedString,
    pub(super) map: SourceMap,
}

/// The passages of one text as it is drawn.
pub(super) struct Drawn {
    text: MappedText,
    /// In the drawn Markdown. `None` for one with nothing to show there.
    marks: Vec<Option<Range<usize>>>,
    pub(super) colors: Vec<(Range<usize>, Hsla)>,
    on_mark: Option<OnMark>,
    offer: Option<Offer>,
    painted: Entity<Painted>,
}

impl Passages {
    /// Gets the text ready, which has its Markdown already: scrolls to a
    /// passage and finds the marks.
    pub(super) fn draw(
        self,
        id: &ElementId,
        text: MappedText,
        window: &mut Window,
        cx: &mut App,
    ) -> Drawn {
        let MappedText { state, source, map } = &text;
        state.update(cx, |state, cx| state.set_hit_testable(true, cx));
        let mut marks: Vec<_> = self
            .marks
            .iter()
            .map(|mark| map.prepared(mark.passage.clone()))
            .collect();
        if parsed(state, source, cx) {
            reveal(&self.reveal, state, map, cx);
        } else {
            marks.fill(None);
        }
        let color = Tokens::current(cx).yellow;
        let colors = self.marks.iter().zip(&marks).filter_map(|(mark, range)| {
            let opacity = if mark.active {
                ACTIVE_MARK_OPACITY
            } else {
                MARK_OPACITY
            };
            Some((range.clone()?, color.opacity(opacity)))
        });
        let colors = colors.collect();
        let painted =
            window.use_keyed_state((id.clone(), "rich-passages"), cx, |_, _| Painted::default());
        Drawn {
            text,
            marks,
            colors,
            on_mark: self.on_mark,
            offer: self.offer,
            painted,
        }
    }
}

/// Whether `state` shows `source`. A long text is parsed in the background,
/// and until then shows what it had.
fn parsed(state: &Entity<TextViewState>, source: &str, cx: &App) -> bool {
    state.read(cx).rendered_text().source() == source
}

fn reveal(reveal: &Reveal, state: &Entity<TextViewState>, map: &SourceMap, cx: &mut App) {
    let Some(passage) = reveal.0.take() else {
        return;
    };
    state.update(cx, |state, cx| {
        let text = state.rendered_text();
        let shown = map
            .prepared(passage)
            .and_then(|range| text.range_for_source(range));
        if let Some(shown) = shown {
            _ = state.reveal_range(shown, cx);
        }
    });
}

impl Drawn {
    pub(super) fn over_mark(&self, cx: &App) -> bool {
        self.painted.read(cx).over_mark
    }

    /// `root`, which holds the text, with its marks to press and the offer
    /// under what is selected.
    pub(super) fn around(
        self,
        root: Stateful<Div>,
        window: &mut Window,
        cx: &mut App,
    ) -> Stateful<Div> {
        let selected = self.painted.read(cx).selected.clone();
        let offer = self.offer.and_then(|offer| {
            let Selected { passage, under } = selected?;
            Some(popover(under?, offer(passage, window, cx), cx))
        });
        let (text, painted) = (self.text, self.painted);
        let root = match self.on_mark {
            Some(on_mark) => pressed(root, &text.state, self.marks, on_mark, &painted),
            None => root,
        };
        // After the text, whose selection is known only once it is painted.
        let watch = canvas(
            |_, _, _| {},
            move |bounds, (), window, cx| {
                let held = &painted.read(cx).selected;
                let now = selected_in(&text, held.as_ref(), bounds, window, cx);
                if *held != now {
                    // A change noted while the window draws starts no frame.
                    cx.defer(move |cx| {
                        painted.update(cx, |painted, cx| {
                            painted.selected = now;
                            cx.notify();
                        });
                    });
                }
            },
        );
        root.relative()
            .child(watch.absolute().top_0().left_0().size_full())
            .children(offer)
    }
}

fn pressed(
    root: Stateful<Div>,
    state: &Entity<TextViewState>,
    marks: Vec<Option<Range<usize>>>,
    on_mark: OnMark,
    painted: &Entity<Painted>,
) -> Stateful<Div> {
    let marks: Rc<[_]> = marks.into();
    let (moved_over, over, painted) = (state.clone(), marks.clone(), painted.clone());
    let state = state.clone();
    root.on_mouse_move(move |event, _, cx| {
        let over_mark = mark_at(moved_over.read(cx), &over, event.position).is_some();
        if painted.read(cx).over_mark != over_mark {
            painted.update(cx, |painted, cx| {
                painted.over_mark = over_mark;
                cx.notify();
            });
        }
    })
    .on_click(move |event, window, cx| {
        let ClickEvent::Mouse(click) = event else {
            return;
        };
        let state = state.read(cx);
        if !state.selected_text().is_empty() {
            return;
        }
        if let Some(index) = mark_at(state, &marks, click.up.position) {
            on_mark(index, window, cx);
        }
    })
}

/// The mark under `point`, and not one that is only the nearest text to it.
fn mark_at(
    state: &TextViewState,
    marks: &[Option<Range<usize>>],
    point: Point<Pixels>,
) -> Option<usize> {
    let hit = state.source_offset_for_point(point)?;
    let (offset, affinity) = (hit.offset(), hit.affinity());
    let caret = state.bounds_for_source_offset(offset, affinity)?;
    let on_text = caret.top() <= point.y
        && point.y <= caret.bottom()
        && (point.x - caret.left()).abs() <= caret.size.height * MARK_HIT_RADIUS;
    if !on_text {
        return None;
    }
    marks.iter().rposition(|mark| {
        mark.as_ref().is_some_and(|mark| {
            if affinity == CaretAffinity::Upstream {
                mark.start < offset && offset <= mark.end
            } else {
                mark.contains(&offset)
            }
        })
    })
}

/// What is selected in the text, once the selection is made. `held` is what
/// was selected when it was last painted.
fn selected_in(
    mapped: &MappedText,
    held: Option<&Selected>,
    bounds: Bounds<Pixels>,
    window: &Window,
    cx: &App,
) -> Option<Selected> {
    let MappedText { state, source, map } = mapped;
    let text = state.read(cx);
    if text.is_selecting() || text.selected_text().trim().is_empty() || !parsed(state, source, cx) {
        return None;
    }
    let range = text.selected_source_range();
    let under = match &range {
        Some(range) => text
            .bounds_for_source_offset(range.end, CaretAffinity::Upstream)
            .map(|caret| caret.bottom_left() - bounds.origin),
        // Nothing says where it ends, but the pointer was there.
        None => held
            .filter(|held| held.passage.is_none())
            .and_then(|held| held.under)
            .or_else(|| Some(window.mouse_position() - bounds.origin)),
    };
    if let Some(anchor) = under
        && !window
            .content_mask()
            .bounds
            .contains(&(bounds.origin + anchor))
    {
        return None;
    }
    Some(Selected {
        passage: range.and_then(|range| map.source(range)),
        under,
    })
}

fn popover(under: Point<Pixels>, offer: AnyElement, cx: &App) -> AnyElement {
    let tokens = Tokens::current(cx);
    let card = div()
        .relative()
        .occlude()
        .p_1p5()
        .mt_1()
        .bg(tokens.surface)
        .border_1()
        .border_color(tokens.line)
        .rounded(tokens.surface_radius)
        .shadow_md()
        .child(offer)
        .keep_text_selection("rich-offer");
    div()
        .absolute()
        .left(under.x)
        .top(under.y)
        .child(crate::anchored::floating(card))
        .into_any_element()
}

#[cfg(test)]
#[path = "passages_tests.rs"]
mod tests;
