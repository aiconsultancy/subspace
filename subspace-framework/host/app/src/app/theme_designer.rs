//! Designer preview lifetime follows the existing shell overlay.

use gpui_kit::{App, AppContext as _, Context, Entity, Window};

use crate::jig::{Jig, JigEvent};

use super::SubspaceApp;

/// Whether the theme designer shows. Only [`SubspaceApp::set_jig`] changes
/// it, so every close goes through `Jig::cancel` and its busy guard.
#[derive(Clone, Copy, Default)]
pub(super) struct JigOpen(bool);

impl JigOpen {
    pub(super) fn get(self) -> bool {
        self.0
    }
}

impl SubspaceApp {
    pub(super) fn set_jig(&mut self, open: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.settings.is_some() || self.jig_open.get() == open {
            return;
        }
        if !open && !self.jig_can_close(cx) {
            return;
        }
        self.jig_open = JigOpen(open);
        if open {
            self.theme_designer(window, cx)
                .update(cx, |jig, cx| jig.begin(window, cx));
        } else if let Some(jig) = &self.jig {
            jig.update(cx, |jig, cx| jig.cancel(window, cx));
            self.focus_active(window, cx);
        }
        cx.notify();
    }

    fn theme_designer(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Entity<Jig> {
        self.jig
            .get_or_insert_with(|| {
                let jig = cx.new(|cx| Jig::new(window, cx));
                self._subscriptions.push(cx.subscribe_in(
                    &jig,
                    window,
                    |app, _, event, window, cx| {
                        let JigEvent::Close = event;
                        app.set_jig(false, window, cx);
                    },
                ));
                jig
            })
            .clone()
    }

    pub(super) fn jig_can_close(&self, cx: &App) -> bool {
        self.jig.as_ref().is_none_or(|jig| jig.read(cx).can_close())
    }

    /// Close the designer, restoring its opening appearance. Returns false
    /// when it stays open because a save is still running.
    pub(super) fn close_jig(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        self.set_jig(false, window, cx);
        !self.jig_open.get()
    }
}
