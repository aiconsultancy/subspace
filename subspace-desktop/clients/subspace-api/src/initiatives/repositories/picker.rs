//! The standard initiative picker in the GitHub Spaces.

use gpui_kit::{
    AnyElement, App, Context, Entity, ParentElement as _, Styled as _, Subscription, WeakEntity,
    Window, div,
};
use subspace_framework::dashboard::menu::{MenuAnchors, MenuEvent};
use subspace_framework::dashboard::{PaletteCommand, Tokens, workspace};

use super::{Catalog, Repositories, Selection};

/// A Space's control and subscription to the shared repository read.
pub struct Picker {
    id: &'static str,
    source: Option<(Entity<Repositories>, Subscription)>,
}

impl Picker {
    pub fn new<T: 'static>(
        id: &'static str,
        changes: impl Fn(&mut T, &mut Context<T>) + 'static,
        cx: &mut Context<T>,
    ) -> Self {
        let source = Repositories::shared(cx).map(|source| {
            let subscription = cx.observe(&source, move |board, _, cx| changes(board, cx));
            (source, subscription)
        });
        Self { id, source }
    }

    pub fn names<'a>(&self, cx: &'a App) -> &'a [String] {
        self.state(cx).map_or(&[], Repositories::names)
    }

    pub fn activate(&self, cx: &mut App) {
        if let Some((source, _)) = &self.source {
            source.update(cx, Repositories::activate);
        }
    }

    pub fn refresh(&self, cx: &mut App) {
        if let Some((source, _)) = &self.source {
            source.update(cx, Repositories::refresh);
        }
    }

    pub fn visible(&self, cx: &App) -> bool {
        self.state(cx).is_some()
    }

    fn state<'a>(&self, cx: &'a App) -> Option<&'a Repositories> {
        let (source, _) = self.source.as_ref()?;
        let state = source.read(cx);
        state.visible(cx).then_some(state)
    }

    pub fn button<T: 'static>(
        &self,
        anchors: &MenuAnchors,
        cx: &mut Context<T>,
        controls: fn(&T) -> (&Self, &MenuAnchors),
    ) -> Option<AnyElement> {
        let state = self.state(cx)?;
        let button = state.catalog.read(cx).button(self.id);
        let button = button.on_click(cx.listener(move |board, _, window, cx| {
            Self::show(controls(board), window, cx);
        }));
        Some(anchors.trigger(self.id, button, cx))
    }

    pub fn command<T: 'static>(
        &self,
        owner: WeakEntity<T>,
        cx: &App,
        controls: fn(&T) -> (&Self, &MenuAnchors),
    ) -> Option<PaletteCommand> {
        self.visible(cx).then(|| {
            PaletteCommand::callback("Switch initiative…", move |window, cx| {
                _ = owner.update(cx, |board, cx| Self::show(controls(board), window, cx));
            })
        })
    }

    fn show<T: 'static>(
        (picker, anchors): (&Self, &MenuAnchors),
        window: &mut Window,
        cx: &mut Context<T>,
    ) {
        cx.notify();
        picker.open(anchors, window, cx);
    }

    fn open(&self, anchors: &MenuAnchors, window: &mut Window, cx: &mut App) {
        let Some(state) = self.state(cx) else {
            return;
        };
        let catalog = state.catalog.clone();
        let Some((menu, revision)) = Catalog::open_picker(&catalog, anchors, self.id, window, cx)
        else {
            return;
        };
        let catalog = catalog.downgrade();
        window
            .subscribe(&menu, cx, move |_, event, _, cx| {
                if let MenuEvent::Pick(value) = event {
                    _ = catalog.update(cx, |catalog, cx| {
                        if catalog.revision() == revision && Selection::current(catalog).is_some() {
                            catalog.pick(value, cx);
                        }
                    });
                }
            })
            .detach();
    }
}

impl Repositories {
    fn visible(&self, cx: &App) -> bool {
        self.available
            && self.selection.is_some()
            && self.selection == Selection::current(self.catalog.read(cx))
    }
}

/// Align the control with the same edge as Channels' initiative picker.
pub fn navigator(
    navigator: workspace::Navigator,
    button: Option<AnyElement>,
    cx: &App,
) -> workspace::Navigator {
    if let Some(button) = button {
        let edge = workspace::text_edge(&Tokens::current(cx));
        navigator
            .section("Initiative")
            .child(div().px(edge).pb_2().child(button))
    } else {
        navigator
    }
}
