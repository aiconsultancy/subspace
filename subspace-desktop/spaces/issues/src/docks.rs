//! The Space's two docks, the navigator and the inspector, by the shared rule
//! ([`workspace::Docks`]): the person's choices, less a dock the window is too
//! narrow for.

use gpui_kit::{App, Context};
use subspace_framework::dashboard::workspace::{DockRoom, Docks, SpaceDock, SpaceDocks};
use subspace_framework::dashboard::{DashboardEvent, Tokens};

use crate::Issues;
use crate::navigator::Pane;

// qual:allow(coupling, oi) reason: "The dock choices read the board's last window width, what it shows and its open side panel; the fitting rule itself is shared and tested apart."
impl Issues {
    /// The room at the last render. An open attachment or decision panel
    /// takes its width first.
    fn dock_room(&self, tokens: &Tokens, cx: &App) -> DockRoom {
        DockRoom::new(self.width, cx).beside(crate::view::issue::panel::side_width(self, tokens))
    }

    /// Whether what shows has an inspector: the list's peek of the selected
    /// issue, the selected notifications in the Inbox, or the open issue's
    /// Properties once it has loaded. The activity feed and the screens
    /// that stand in for the list have none.
    pub(crate) fn has_inspector(&self) -> bool {
        match &self.issue_view.snapshot {
            Some(open) => open.detail().is_some(),
            None if matches!(self.pane, Pane::Inbox) => self.is_ready(),
            None => {
                (!self.layout.compact
                    || self
                        .list
                        .selected()
                        .and_then(|key| self.issue(key))
                        .is_some())
                    && !matches!(self.pane, Pane::Activity)
                    && !(crate::initiative::no_initiative_projects(self) && self.is_ready())
                    && subspace_issues_core::scope::body(&self.access, &self.listing).controls()
            }
        }
    }

    /// The docks that show now.
    pub(crate) fn shown_docks(&self, tokens: &Tokens, cx: &App) -> Docks {
        self.docks
            .fit(self.has_inspector(), self.dock_room(tokens, cx))
    }

    /// The docks the status bar's switches show: the navigator always, the
    /// inspector only where there is one, each as it shows now.
    pub(crate) fn space_docks(&self, cx: &App) -> SpaceDocks {
        let shown = self.shown_docks(&Tokens::current(cx), cx);
        SpaceDocks {
            navigator: Some(shown.navigator),
            inspector: self.has_inspector().then_some(shown.inspector),
        }
    }

    /// The pane's width beside the docks that show, less an open attachment
    /// or decision panel. It decides the list's lanes and the page's layout.
    pub(crate) fn pane_width(&self, tokens: &Tokens, cx: &App) -> f32 {
        self.shown_docks(tokens, cx)
            .pane_width(self.dock_room(tokens, cx))
    }

    /// A dock's switch, or the inspector's Close.
    pub(crate) fn toggle_dock(&mut self, dock: SpaceDock, cx: &mut Context<Self>) {
        let shown = self.shown_docks(&Tokens::current(cx), cx);
        match self.docks.switch(crate::ID, dock, shown, cx) {
            Ok(()) => cx.notify(),
            Err(held_back) => cx.emit(DashboardEvent::Toast(held_back)),
        }
    }
}
