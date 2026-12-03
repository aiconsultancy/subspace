//! The optional quit confirmation (REQ-34). Boards and the docked terminal
//! name their busy programs through `quit_warnings`; the shell names none. Quit and
//! restart, after an update installs, takes the same path.

use gpui_kit::{
    AnyElement, App, Context, FocusHandle, Global, InteractiveElement as _, IntoElement, Keystroke,
    ParentElement, SharedString, WeakEntity, Window, div,
};
use subspace_dashboard::action::{Intent, dialog_button};
use subspace_dashboard::{Tokens, dialog, prefs};
use subspace_lucide::IconName;

use super::SubspaceApp;
use super::keys::save_prefs;
use crate::settings::CONFIRM_QUIT_KEY;

#[derive(Default)]
struct ExitWindows(Vec<WeakEntity<SubspaceApp>>);

impl Global for ExitWindows {}

pub(super) fn register(cx: &mut Context<SubspaceApp>) {
    let current = cx.weak_entity();
    let windows = &mut cx.default_global::<ExitWindows>().0;
    windows.retain(|window| window.upgrade().is_some());
    windows.push(current);
}

/// Read peer windows without re-entering the window handling the exit.
fn peer_exit_warnings(cx: &Context<SubspaceApp>) -> Vec<SharedString> {
    let current = cx.weak_entity();
    cx.try_global::<ExitWindows>()
        .into_iter()
        .flat_map(|windows| &windows.0)
        .filter(|window| **window != current)
        .filter_map(WeakEntity::upgrade)
        .flat_map(|window| window.read(cx).exit_warnings(cx))
        .collect()
}

/// What happens after the app quits.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Exit {
    Quit,
    /// Open the app again, as after installing an update.
    Restart,
}

impl Exit {
    fn title(self) -> &'static str {
        match self {
            Self::Quit => "Quit",
            Self::Restart => "Quit and restart",
        }
    }
}

impl SubspaceApp {
    pub(super) fn request_quit(&mut self, cx: &mut Context<Self>) {
        self.request_exit(Exit::Quit, cx);
    }

    pub(super) fn request_restart(&mut self, cx: &mut Context<Self>) {
        self.request_exit(Exit::Restart, cx);
    }

    fn request_exit(&mut self, exit: Exit, cx: &mut Context<Self>) {
        let confirm = prefs::get(cx, CONFIRM_QUIT_KEY).as_deref() == Some("true");
        let warnings = if confirm || exit == Exit::Restart {
            self.exit_warnings(cx)
                .into_iter()
                .chain(peer_exit_warnings(cx))
                .collect()
        } else {
            Vec::new()
        };
        if !confirm && warnings.is_empty() {
            exit_now(exit, cx);
            return;
        }
        self.quit_exit = exit;
        self.quit_warnings = Some(warnings);
        cx.notify();
    }

    fn exit_warnings(&self, cx: &App) -> Vec<SharedString> {
        let warnings = self
            .dashboards
            .iter()
            .chain(self.parked.iter().map(|parked| &parked.handle))
            .map(|dashboard| dashboard.quit_warnings(cx))
            .chain([self.terminal_quit_warnings(cx)])
            .collect::<Vec<_>>();
        collect_quit_warnings(&warnings)
    }

    fn cancel_quit(&mut self, cx: &mut Context<Self>) {
        self.quit_warnings = None;
        cx.notify();
    }

    pub(super) fn render_quit_dialog(
        &self,
        tokens: &Tokens,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let warnings = self.quit_warnings.as_ref()?;
        let exit = self.quit_exit;
        let focus = quit_focus(cx);
        let body = div().child(quit_heading(exit, warnings)).children(
            warnings
                .iter()
                .map(|warning| div().child(warning.clone()).into_any_element()),
        );
        let footer = dialog::footer()
            .child(
                dialog_button("cancel-quit", Intent::Neutral, Some(IconName::X), "Cancel")
                    .track_focus(&focus.cancel)
                    .on_click(cx.listener(|app, _, _, cx| app.cancel_quit(cx))),
            )
            .child(
                dialog_button(
                    "confirm-quit",
                    Intent::Primary,
                    Some(confirm_icon(exit)),
                    exit.title(),
                )
                .track_focus(&focus.confirm)
                .on_click(cx.listener(move |_, _, _, cx| exit_now(exit, cx))),
            );
        let order = [focus.cancel.clone(), focus.confirm.clone()];
        let frame = dialog::frame(tokens, dialog::DialogWidth::D540, exit.title())
            .capture_key_down(move |event, window, cx| {
                if tab_moves(&order, &event.keystroke, window, cx) {
                    cx.stop_propagation();
                }
            })
            .child(body)
            .child(footer);
        Some(dialog::backdrop(tokens, frame).into_any_element())
    }
}

/// The confirmation's buttons' focus, made once, so the keyboard can
/// answer it, as over the sign-in dialog.
#[derive(Clone)]
pub(super) struct QuitFocus {
    pub cancel: FocusHandle,
    pub confirm: FocusHandle,
}

impl Global for QuitFocus {}

pub(super) fn quit_focus(cx: &mut App) -> QuitFocus {
    if let Some(focus) = cx.try_global::<QuitFocus>() {
        return focus.clone();
    }
    let focus = QuitFocus {
        cancel: cx.focus_handle(),
        confirm: cx.focus_handle(),
    };
    cx.set_global(focus.clone());
    focus
}

/// Tab and Shift-Tab move between the confirmation's two buttons. True when
/// `keys` was one of them.
fn tab_moves(
    order: &[FocusHandle; 2],
    keys: &Keystroke,
    window: &mut Window,
    cx: &mut App,
) -> bool {
    let plain = !(keys.modifiers.control || keys.modifiers.alt || keys.modifiers.platform);
    if keys.key != "tab" || !plain {
        return false;
    }
    let next = usize::from(order[0].is_focused(window));
    window.focus(&order[next], cx);
    true
}

/// Save the preferences and quit, then open the app again for a restart.
/// Dropping the window drops every dashboard, so a board's own teardown (a
/// terminal closing its sessions) runs. GPUI's restart waits for this
/// process to end, then opens the app bundle or executable, which an
/// installed update has already replaced.
fn exit_now(exit: Exit, cx: &mut App) {
    save_prefs(cx);
    match exit {
        Exit::Quit => cx.quit(),
        Exit::Restart => cx.restart(),
    }
}

fn confirm_icon(exit: Exit) -> subspace_lucide::SvgIcon {
    match exit {
        Exit::Quit => IconName::LogOut,
        Exit::Restart => IconName::RotateCw,
    }
}

fn quit_heading(exit: Exit, warnings: &[SharedString]) -> &'static str {
    match (exit, warnings.is_empty()) {
        (Exit::Quit, true) => "Quit the app?",
        (Exit::Restart, true) => "Quit and restart the app?",
        (_, false) => "Review these before you continue.",
    }
}

fn collect_quit_warnings(warnings: &[Vec<SharedString>]) -> Vec<SharedString> {
    warnings
        .iter()
        .flat_map(|board| board.iter().cloned())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{Exit, collect_quit_warnings, confirm_icon, quit_heading};
    use gpui_kit::SharedString;

    #[test]
    fn quit_warnings_keep_board_order() {
        let warnings = collect_quit_warnings(&[
            vec![SharedString::from("vim")],
            vec![SharedString::from("sleep"), SharedString::from("top")],
        ]);
        assert_eq!(warnings, ["vim", "sleep", "top"]);
    }

    #[test]
    fn a_restart_names_itself_in_the_confirmation() {
        assert_eq!(Exit::Quit.title(), "Quit");
        assert_eq!(Exit::Restart.title(), "Quit and restart");
        assert_ne!(confirm_icon(Exit::Quit), confirm_icon(Exit::Restart));
    }

    #[test]
    fn the_heading_names_the_action_or_asks_to_review_warnings() {
        assert_eq!(quit_heading(Exit::Quit, &[]), "Quit the app?");
        assert_eq!(
            quit_heading(Exit::Restart, &[]),
            "Quit and restart the app?"
        );
        assert_eq!(
            quit_heading(
                Exit::Restart,
                &[SharedString::from("Unsaved issue changes")]
            ),
            "Review these before you continue."
        );
    }
}
