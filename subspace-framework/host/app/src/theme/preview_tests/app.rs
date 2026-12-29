//! Shared application fixture for shell tests.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use gpui_kit::App;
use subspace_dashboard::{CurrentProduct, prefs};
use subspace_product::ProductContext;

use crate::product::ProductFiles;

fn init_app_with_context(
    cx: &mut App,
    root: &Path,
    state_file: PathBuf,
    context: Arc<ProductContext>,
) {
    gpui_kit::init(cx);
    cx.set_global(CurrentProduct(context));
    cx.set_global(ProductFiles {
        config: root.join("config.json"),
        state: state_file.clone(),
    });
    prefs::init_file(Some(state_file), cx);
}

const FIXTURE_THEMES: &[&str] = &[
    "one-dark",
    "cupertino",
    "solarized",
    "twilight-two",
    "subspace-channel",
];

/// The common shell fixture: only the themes those tests select are loaded.
pub(crate) fn init_app(cx: &mut App, root: &Path, state_file: PathBuf) {
    let mut context = super::product_context(root);
    context.product.themes = FIXTURE_THEMES
        .iter()
        .map(|id| subspace_product::parse_identity(id).unwrap())
        .collect();
    init_app_with_context(cx, root, state_file, Arc::new(context));
}

/// The complete embedded catalogue, for theme-catalogue tests.
pub(crate) fn init_app_full(cx: &mut App, root: &Path, state_file: PathBuf) {
    init_app_with_context(cx, root, state_file, Arc::new(super::product_context(root)));
}
