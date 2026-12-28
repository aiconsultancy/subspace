//! A comparison on show: what changed between two versions in one column, or
//! either of them whole.

use std::sync::Arc;

use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    AppContext as _, Context, Hsla, InteractiveElement as _, IntoElement, ParentElement as _,
    Render, Rgba, SharedString, Styled as _, Task, TestSupportExt as _, Window, div,
};
use subspace_framework::dashboard::{
    Tokens, feedback,
    segmented::{self, Segment},
};

use super::{Changes, Version};
use crate::{documents::prepared::Prepared, view::heading};

/// How strongly a change is tinted. Its strike or underline says the same
/// without colour.
const TINT: f32 = 0.18;

/// A version, with what the switch and the legend call it.
pub(in crate::documents) struct Named {
    /// Such as `Revision 3`.
    pub(in crate::documents) name: SharedString,
    /// What the marks on its own text mean.
    pub(in crate::documents) mark: SharedString,
    pub(in crate::documents) title: String,
    pub(in crate::documents) content: String,
}

impl Named {
    fn version(&self) -> Version<'_> {
        Version {
            title: &self.title,
            content: &self.content,
        }
    }
}

/// What the switch shows.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Choice {
    Changes,
    Whole(usize),
}

pub(in crate::documents) struct Comparison {
    /// The old version, then the new one.
    versions: Arc<[Named; 2]>,
    /// The order the switch offers them in.
    order: [usize; 2],
    choice: Choice,
    /// `None` until the comparison is made.
    changes: Option<Changes>,
    marked: Prepared,
    whole: [Prepared; 2],
    _task: Task<()>,
}

impl Comparison {
    pub(in crate::documents) fn new(old: Named, new: Named, cx: &mut Context<Self>) -> Self {
        let versions = Arc::new([old, new]);
        let compared = versions.clone();
        let changes = cx.background_spawn(async move {
            let [old, new] = &*compared;
            Changes::between(old.version(), new.version())
        });
        Self {
            versions,
            order: [0, 1],
            choice: Choice::Changes,
            changes: None,
            marked: Prepared::default(),
            whole: Default::default(),
            _task: cx.spawn(async move |this, cx| {
                let changes = changes.await;
                _ = this.update(cx, |this, cx| {
                    this.changes = Some(changes);
                    cx.notify();
                });
            }),
        }
    }

    /// Offers the new version before the old one.
    pub(in crate::documents) fn new_first(mut self) -> Self {
        self.order = [1, 0];
        self
    }

    fn switch(&self, tokens: &Tokens, cx: &Context<Self>) -> impl IntoElement {
        let choices = [
            Choice::Changes,
            Choice::Whole(self.order[0]),
            Choice::Whole(self.order[1]),
        ];
        let segments = choices.map(|choice| match choice {
            Choice::Changes => Segment::new("Changes"),
            Choice::Whole(version) => Segment::new(self.versions[version].name.clone()),
        });
        let selected = choices.iter().position(|choice| *choice == self.choice);
        let owner = cx.weak_entity();
        segmented::control(
            "document-comparison",
            segments,
            selected,
            tokens,
            move |index, _, _, cx| {
                _ = owner.update(cx, |this, cx| {
                    this.choice = choices[index];
                    cx.notify();
                });
            },
        )
    }

    /// What the marks mean.
    fn legend(&self, tokens: &Tokens) -> impl IntoElement {
        let [old, new] = [0, 1].map(|version| self.versions[version].mark.clone());
        h_flex()
            .id("document-comparison-legend")
            .test_support()
            .flex_wrap()
            .gap_x_4()
            .gap_y_1()
            .text_size(tokens.secondary_size())
            .child(div().line_through().bg(tint(tokens.red)).child(old))
            .child(div().underline().bg(tint(tokens.green)).child(new))
    }
}

impl Render for Comparison {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        let page = v_flex()
            .id("document-comparison-page")
            .test_support()
            .min_w_0()
            .gap_4()
            .child(h_flex().child(self.switch(&tokens, cx)));
        let id = |part| format!("document-comparison:{}:{part}", cx.entity_id());
        if let Choice::Whole(version) = self.choice {
            let Named { title, content, .. } = &self.versions[version];
            return page
                .child(heading(title.clone(), &tokens))
                .child(self.whole[version].draw(id(version), || content.clone()));
        }
        let Some(changes) = &self.changes else {
            return page.child(feedback::loading_line(
                &tokens,
                "document-comparison-loading",
                "Comparing…",
            ));
        };
        if !changes.any {
            return page.child(feedback::empty_line(
                &tokens,
                "document-comparison-same",
                "Both versions read the same.",
            ));
        }
        let colours = [tokens.red, tokens.green].map(|colour| hex(tint(colour)));
        let [removed, added] = &colours;
        page.child(self.legend(&tokens)).child(
            self.marked
                .draw(id(2), || changes.markdown([removed, added])),
        )
    }
}

fn tint(colour: Hsla) -> Hsla {
    colour.opacity(TINT)
}

/// `#rrggbbaa`, as the rich text takes a mark's colour.
fn hex(colour: Hsla) -> String {
    format!("#{:08x}", u32::from(Rgba::from(colour)))
}
