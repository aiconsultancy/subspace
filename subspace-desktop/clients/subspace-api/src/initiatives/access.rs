//! Invalidate the shared catalogue before starting a new scoped read.

use gpui_kit::App;

use super::Session;

pub(crate) fn discard_initiatives(cx: &mut App) {
    if let Some(session) = cx.try_global::<Session>() {
        session.0.clone().update(cx, |catalog, cx| {
            catalog.reset(None);
            catalog.verified_at = None;
            catalog.refresh(cx);
        });
    }
}
