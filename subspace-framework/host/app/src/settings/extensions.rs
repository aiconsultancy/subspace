//! Product-composed Settings pages. Each retained view owns its operations.

use gpui_kit::{AnyView, App, Global, Window};
use subspace_lucide::IconName;

/// A product capability's destination in Settings.
#[derive(Clone, Copy)]
#[non_exhaustive]
pub struct SettingsExtension {
    pub id: &'static str,
    pub title: &'static str,
    pub icon: IconName,
    pub create: fn(&mut Window, &mut App) -> AnyView,
    github_credentials: bool,
    group: Option<(&'static str, fn(&App) -> bool)>,
    named: Option<fn(&App) -> (&'static str, IconName)>,
}

// qual:allow(dry, boilerplate) reason: "Products register pages in const statics, so the optional choices are const builder methods; derive macros cannot be const."
impl SettingsExtension {
    pub const fn new(
        id: &'static str,
        title: &'static str,
        icon: IconName,
        create: fn(&mut Window, &mut App) -> AnyView,
    ) -> Self {
        Self {
            id,
            title,
            icon,
            create,
            github_credentials: false,
            group: None,
            named: None,
        }
    }

    /// Show this page's title and icon from the app's state, such as the
    /// fleet universe, in place of `title` and `icon`. The id stays the
    /// same, and Settings asks again when it saves.
    // qual:api — products name pages after a preference.
    pub const fn named_by(mut self, named: fn(&App) -> (&'static str, IconName)) -> Self {
        self.named = Some(named);
        self
    }

    /// The page as Settings shows it now.
    fn presented(mut self, cx: &App) -> Self {
        if let Some(named) = self.named {
            (self.title, self.icon) = named(cx);
        }
        self
    }

    /// Compose the shared GitHub account and token draft above this view.
    // qual:api
    pub const fn with_github_credentials(mut self) -> Self {
        self.github_credentials = true;
        self
    }

    /// Put this page in the product's group between Application and Spaces.
    /// The product supplies one group title and decides when its pages are available.
    // qual:api — external products register account-dependent Settings pages.
    pub const fn in_product_group(
        mut self,
        title: &'static str,
        visible: fn(&App) -> bool,
    ) -> Self {
        self.group = Some((title, visible));
        self
    }

    pub(crate) fn group(&self) -> Option<&'static str> {
        self.group.map(|(title, _)| title)
    }

    fn visible(&self, cx: &App) -> bool {
        self.group.is_none_or(|(_, visible)| visible(cx))
    }

    pub const fn has_github_credentials(&self) -> bool {
        self.github_credentials
    }
}

pub(crate) struct SettingsExtensions(pub &'static [SettingsExtension]);
impl Global for SettingsExtensions {}

pub(super) fn registrations(cx: &App) -> &'static [SettingsExtension] {
    cx.try_global::<SettingsExtensions>()
        .map_or(&[], |extensions| extensions.0)
}

/// Every registered page with the title and icon it shows now.
pub(in crate::settings) fn presented(cx: &App) -> Vec<SettingsExtension> {
    registrations(cx)
        .iter()
        .map(|extension| extension.presented(cx))
        .collect()
}

pub(in crate::settings) fn visible(cx: &App) -> Vec<SettingsExtension> {
    presented(cx)
        .into_iter()
        .filter(|extension| extension.visible(cx))
        .collect()
}

pub(super) fn create_views(window: &mut Window, cx: &mut App) -> Vec<(&'static str, AnyView)> {
    visible(cx)
        .iter()
        .map(|extension| (extension.id, (extension.create)(window, cx)))
        .collect()
}

pub(super) fn reconcile(
    views: &mut Vec<(&'static str, AnyView)>,
    window: &mut Window,
    cx: &mut App,
) -> bool {
    let offered = visible(cx);
    if views
        .iter()
        .map(|(id, _)| *id)
        .eq(offered.iter().map(|page| page.id))
    {
        return false;
    }
    let previous = std::mem::take(views);
    *views = offered
        .iter()
        .map(|page| {
            let view = previous
                .iter()
                .find(|(id, _)| *id == page.id)
                .map_or_else(|| (page.create)(window, cx), |(_, view)| view.clone());
            (page.id, view)
        })
        .collect();
    true
}

#[cfg(test)]
mod tests {
    use super::{SettingsExtension, SettingsExtensions};
    use gpui_kit::{
        AnyView, App, AppContext as _, Context, Global, IntoElement, Render, TestAppContext,
        Window, div,
    };
    struct Extension;
    struct Creates(usize);
    impl Global for Creates {}
    impl Render for Extension {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            div()
        }
    }
    fn create(_: &mut Window, cx: &mut App) -> AnyView {
        cx.global_mut::<Creates>().0 += 1;
        cx.new(|_| Extension).into()
    }
    const EXTENSIONS: &[SettingsExtension] = &[SettingsExtension::new(
        "fixture",
        "Fixture",
        subspace_lucide::IconName::Settings,
        create,
    )];

    struct Connected(bool);
    impl Global for Connected {}

    const GROUPED: &[SettingsExtension] = &[
        EXTENSIONS[0],
        SettingsExtension::new(
            "managed",
            "Managed",
            subspace_lucide::IconName::Ship,
            create,
        )
        .in_product_group("Service", |cx| cx.global::<Connected>().0),
    ];

    #[gpui_kit::test]
    fn product_pages_follow_account_visibility(cx: &mut TestAppContext) {
        use crate::settings::SettingsPage;

        let directory = tempfile::tempdir().unwrap();
        cx.update(|cx| {
            cx.set_global(Creates(0));
            cx.set_global(Connected(false));
            cx.set_global(SettingsExtensions(GROUPED));
        });
        let handle = crate::settings::preview_tests::open_settings(directory.path(), cx);
        handle
            .update(cx, |settings, window, cx| {
                let page = SettingsPage::Extension("managed");
                assert!(!settings.navigation.contains(&page));
                assert_eq!(settings.extensions.len(), 1);
                let unchanged = settings.extensions[0].1.entity_id();

                cx.global_mut::<Connected>().0 = true;
                settings.reconcile_extensions(window, cx);
                assert!(settings.navigation.contains(&page));
                assert_eq!(settings.extensions.len(), 2);

                settings.page = page;
                cx.global_mut::<Connected>().0 = false;
                settings.reconcile_extensions(window, cx);
                assert_eq!(settings.page, SettingsPage::General);
                assert_eq!(settings.extensions[0].1.entity_id(), unchanged);
                assert_eq!(settings.extensions.len(), 1);
                settings.restore_preview(window, cx).unwrap();
            })
            .unwrap();
    }

    #[gpui_kit::test]
    fn a_named_page_shows_the_title_and_icon_its_product_chooses(cx: &mut TestAppContext) {
        const NAMED: &[SettingsExtension] = &[EXTENSIONS[0].named_by(|cx| {
            if cx.global::<Connected>().0 {
                ("Productions", subspace_lucide::IconName::Clapperboard)
            } else {
                ("Fleets", subspace_lucide::IconName::Ship)
            }
        })];
        cx.update(|cx| {
            cx.set_global(Connected(false));
            cx.set_global(SettingsExtensions(NAMED));
            assert_eq!(super::presented(cx)[0].title, "Fleets");
            cx.global_mut::<Connected>().0 = true;
            let page = super::visible(cx)[0];
            assert_eq!((page.id, page.title), ("fixture", "Productions"));
            assert_eq!(page.icon, subspace_lucide::IconName::Clapperboard);
        });
    }

    #[test]
    fn github_credentials_require_explicit_extension_opt_in() {
        assert!(!EXTENSIONS[0].has_github_credentials());
        assert!(
            EXTENSIONS[0]
                .with_github_credentials()
                .has_github_credentials()
        );
    }

    #[gpui_kit::test]
    fn application_extensions_are_retained_and_absent_products_need_no_extension(
        cx: &mut TestAppContext,
    ) {
        let directory = tempfile::tempdir().unwrap();
        cx.update(|cx| {
            cx.set_global(Creates(0));
            cx.set_global(SettingsExtensions(EXTENSIONS));
        });
        let settings = crate::settings::preview_tests::open_settings(directory.path(), cx);
        settings
            .update(cx, |settings, window, cx| {
                assert_eq!(cx.global::<Creates>().0, 1);
                assert!(
                    settings
                        .navigation
                        .contains(&crate::settings::SettingsPage::Extension("fixture"))
                );
                let view = settings.extensions[0].1.clone();
                settings.reconcile_boards(window, cx);
                assert_eq!(settings.extensions[0].1.entity_id(), view.entity_id());
                assert_eq!(cx.global::<Creates>().0, 1);
                settings.restore_preview(window, cx).unwrap();
            })
            .unwrap();
        cx.update(|cx| {
            cx.set_global(SettingsExtensions(&[]));
            assert!(super::registrations(cx).is_empty());
        });
    }
}
