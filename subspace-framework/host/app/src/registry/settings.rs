//! Registration builders for board-owned Settings controls.

use std::sync::Arc;

use gpui_kit::App;

use subspace_dashboard::settings::BoardFields;

use super::BoardRegistration;

impl BoardRegistration {
    /// Read current manifest metadata each time Settings opens.
    // qual:api
    pub fn with_field_source(
        self,
        source: impl Fn() -> Option<BoardFields> + Send + Sync + 'static,
    ) -> Self {
        self.with_app_field_source(move |_| source())
    }

    /// Read current metadata each time Settings opens, from app state such
    /// as a preference the fields' wording follows.
    pub fn with_app_field_source(
        mut self,
        source: impl Fn(&App) -> Option<BoardFields> + Send + Sync + 'static,
    ) -> Self {
        self.fields = Some(Arc::new(source));
        self
    }
}
