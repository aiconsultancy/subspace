//! The Space's two docks, the navigator and the inspector, by the shared rule
//! ([`workspace::Docks`]): the person's choices, less a dock there is no room
//! for.

use gpui_kit::{App, Context, IntoElement, Styled as _, canvas};
use subspace_framework::dashboard::workspace::{DockRoom, Docks, SpaceDock, navigator_position};
use subspace_framework::dashboard::{Dashboard as _, DashboardEvent, measure};

use crate::Projects;

// qual:allow(coupling, oi) reason: "The shared dock rule needs the Space's saved choices and the width it is drawn in."
impl Projects {
    /// The window's width, less what the shell draws beside the Space.
    fn dock_room(&self, cx: &App) -> DockRoom {
        DockRoom::new(self.width, cx).beside(self.beside)
    }

    /// The docks that show now.
    pub(crate) fn shown_docks(&self, cx: &App) -> Docks {
        self.docks.fit(true, self.dock_room(cx))
    }

    /// The pane's width beside the docks that show.
    pub(crate) fn pane_width(&self, cx: &App) -> f32 {
        self.shown_docks(cx).pane_width(self.dock_room(cx))
    }

    /// Whether the navigator lists the open project's sections. At the top it
    /// is one flat strip, which holds the projects alone.
    pub(crate) fn navigator_has_sections(&self, cx: &App) -> bool {
        self.shown_docks(cx).navigator && !navigator_position::top(cx)
    }

    /// Whether the toolbar lists the open project's sections instead.
    pub(crate) fn needs_view_menu(&self, cx: &App) -> bool {
        self.selected.is_some() && !self.navigator_has_sections(cx)
    }

    /// A dock's switch, or the inspector's Close.
    pub(crate) fn switch_dock(&mut self, dock: SpaceDock, cx: &mut Context<Self>) {
        let shown = self.shown_docks(cx);
        match self.docks.switch(Self::ID, dock, shown, cx) {
            Ok(()) => cx.notify(),
            Err(held_back) => cx.emit(DashboardEvent::Toast(held_back)),
        }
    }

    /// Fills the Space and draws nothing. It keeps `beside` to what the shell
    /// draws there.
    pub(crate) fn measure_beside(cx: &Context<Self>) -> impl IntoElement + use<> {
        let owner = cx.weak_entity();
        canvas(
            move |bounds, window, cx| {
                let beside = f32::from(window.viewport_size().width - bounds.size.width);
                // The window asks for no frame when a view changes as it draws.
                cx.defer(move |cx| {
                    _ = owner.update(cx, |this, cx| {
                        if measure::changed(this.beside, beside) {
                            this.beside = beside;
                            cx.notify();
                        }
                    });
                });
            },
            |_, (), _, _| {},
        )
        .absolute()
        .inset_0()
    }
}
