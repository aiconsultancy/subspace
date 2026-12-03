//! The single constructor boundary for native Markdown parsing.
use gpui_kit::base::TextViewState;
use gpui_kit::{App, AppContext as _, ElementId, Entity, Window};

pub(super) type Provider = Box<dyn FnOnce(&Window, &App) -> Option<Entity<TextViewState>>>;

/// The constructor is a defensive boundary even when a caller has prepared text.
/// Rechecking uses the shared preflight cache and deliberately keeps raw input safe.
pub(crate) fn create(source: &str, cx: &mut App) -> Entity<TextViewState> {
    let source = super::markdown_guard::prepare(source.to_owned().into());
    cx.new(|cx| TextViewState::markdown(&source, cx))
}

pub(super) fn existing_state(
    provider: Option<Provider>,
    id: &ElementId,
    scope: Option<&crate::find_in_page::scope::Scope>,
    window: &Window,
    cx: &App,
) -> Option<Entity<TextViewState>> {
    provider
        .and_then(|provider| provider(window, cx))
        .or_else(|| {
            let scope = scope?;
            scope.session.read(cx).pooled(id, scope.identity.as_ref())
        })
}
