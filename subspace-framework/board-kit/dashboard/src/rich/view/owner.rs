//! Retain the native view and its menu target across frames.
use gpui_kit::{App, Context, ElementId, Entity, Subscription, Window, base::TextViewState};
use std::sync::{Arc, Mutex};
pub(super) struct Owner {
    pub(super) state: Entity<TextViewState>,
    pub(super) target: Arc<Mutex<Option<String>>>,
    _subscription: Subscription,
}
impl Owner {
    fn new(source: &str, supplied: Option<Entity<TextViewState>>, cx: &mut Context<Self>) -> Self {
        let state = supplied.unwrap_or_else(|| super::super::native_state::create(source, cx));
        let subscription = cx.observe(&state, |_, _, cx| cx.notify());
        Self {
            state,
            target: Arc::default(),
            _subscription: subscription,
        }
    }
    fn adopt(&mut self, state: Entity<TextViewState>, cx: &mut Context<Self>) {
        if self.state == state {
            return;
        }
        self._subscription = cx.observe(&state, |_, _, cx| cx.notify());
        self.state = state;
        self.target = Arc::default();
        cx.notify();
    }
}

pub(super) fn retained_owner(
    id: &ElementId,
    source: &str,
    pooled: Option<Entity<TextViewState>>,
    window: &mut Window,
    cx: &mut App,
) -> Entity<Owner> {
    let initial = pooled.clone();
    let owner = window.use_keyed_state((id.clone(), "rich-owner"), cx, |_, cx| {
        Owner::new(source, initial, cx)
    });
    if let Some(state) = pooled {
        owner.update(cx, |owner, cx| owner.adopt(state, cx));
    }
    owner
}
