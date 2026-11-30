//! Embedded toolbar artwork, with GPUI Kit's assets kept as the fallback.

use std::borrow::Cow;

use gpui_kit::component::{ActiveTheme as _, ThemeMode};
use gpui_kit::{
    AnyElement, App, AssetSource, Global, InteractiveElement as _, IntoElement as _, ObjectFit,
    ParentElement as _, Pixels, Result, SharedString, Styled as _, StyledImage as _,
    TestSupportExt as _, div, img, px, rgb, svg,
};

/// Preserve the artwork's baked brand tones when drawing its alpha mask.
const DARK_MARK_TONE: u32 = 0xF0EFED;
const LIGHT_MARK_TONE: u32 = 0x111111;
/// Artwork proportions are positive; zero is the absence of a usable ratio.
const NO_RATIO: f32 = 0.;
/// A width and height in the same proportion.
const SQUARE: f32 = 1.;

/// How the product's themed marks (`product-dark.svg`, `product-light.svg`)
/// are drawn. The compatibility `product.svg` always keeps its colours.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum LogoStyle {
    /// A one-tone mask tinted with the theme's mark tone.
    #[default]
    Mask,
    /// The artwork as an image, keeping every colour it was drawn with.
    Image,
}

/// How the product's mark is drawn, and the side of its square toolbar slot
/// in logical pixels. [`ProductLogo::DEFAULT`] is a tinted mask at 14 px.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ProductLogo {
    pub style: LogoStyle,
    pub size: f32,
}

impl ProductLogo {
    pub const DEFAULT: Self = Self {
        style: LogoStyle::Mask,
        size: 14.,
    };
}

impl Default for ProductLogo {
    fn default() -> Self {
        Self::DEFAULT
    }
}

impl Global for ProductLogo {}

fn current_logo(cx: &App) -> ProductLogo {
    cx.try_global::<ProductLogo>().copied().unwrap_or_default()
}

/// The toolbar slot's side, from the product's configuration.
pub(crate) fn toolbar_logo_size(cx: &App) -> Pixels {
    px(current_logo(cx).size)
}

/// Resolve on every render. Distinct asset paths keep GPUI's image cache valid
/// across theme changes without changing the registered asset provider.
pub(crate) fn product_logo(cx: &App, size: Pixels) -> AnyElement {
    let path = product_logo_path(cx.asset_source().as_ref(), cx);
    let drawing = mark_drawing(path, cx.theme().mode, current_logo(cx).style);
    let artwork = match drawing {
        MarkDrawing::Image => None,
        MarkDrawing::Mask(_) => cx.asset_source().load(path).ok().flatten(),
    };
    logo_element(path, drawing, artwork.as_deref(), size)
}

#[derive(Debug, PartialEq, Eq)]
enum MarkDrawing {
    Image,
    Mask(u32),
}

fn mark_drawing(path: &str, mode: ThemeMode, style: LogoStyle) -> MarkDrawing {
    match (path, style, mode) {
        ("product.svg", _, _) | (_, LogoStyle::Image, _) => MarkDrawing::Image,
        (_, LogoStyle::Mask, ThemeMode::Dark) => MarkDrawing::Mask(DARK_MARK_TONE),
        (_, LogoStyle::Mask, ThemeMode::Light) => MarkDrawing::Mask(LIGHT_MARK_TONE),
    }
}

/// The optional product-supplied logo keeps its colours and proportions.
pub(crate) fn organization_logo(cx: &App, size: Pixels) -> Option<AnyElement> {
    const PATH: &str = "organization.svg";
    cx.asset_source().load(PATH).ok().flatten().map(|_| {
        img(PATH)
            .size(size)
            .object_fit(ObjectFit::Contain)
            .into_any_element()
    })
}

/// Rasterise themed marks at the slot's device-pixel size. Compatibility
/// artwork, and any mark the product draws as an image, retains its own
/// colours rather than becoming a one-tone mask.
fn logo_element(
    path: &'static str,
    drawing: MarkDrawing,
    artwork: Option<&[u8]>,
    slot: Pixels,
) -> AnyElement {
    match drawing {
        MarkDrawing::Image => img(path)
            .size(slot)
            .object_fit(ObjectFit::Contain)
            .into_any_element(),
        MarkDrawing::Mask(tone) => {
            let artwork_size = contained_mark_size(slot, artwork.and_then(mark_aspect_ratio));
            div()
                .size(slot)
                .flex()
                .items_center()
                .justify_center()
                .overflow_hidden()
                .child(
                    svg()
                        .path(path)
                        .w(artwork_size.width)
                        .h(artwork_size.height)
                        .text_color(rgb(tone))
                        .id("product-mark-artwork")
                        .test_support(),
                )
                .into_any_element()
        }
    }
}

/// The artwork's box inside the square slot. GPUI's `svg()` draws at the
/// width it is given and keeps the artwork's proportions, so a tall mark must
/// be given a narrower box or it paints past the slot.
fn contained_mark_size(slot: Pixels, ratio: Option<f32>) -> gpui_kit::Size<Pixels> {
    let side = f32::from(slot);
    let (width, height) = match ratio.filter(|ratio| ratio.is_finite() && *ratio > NO_RATIO) {
        Some(ratio) if ratio >= SQUARE => (side, side / ratio),
        Some(ratio) => (side * ratio, side),
        None => (side, side),
    };
    gpui_kit::size(px(width), px(height))
}

/// The width-to-height ratio the pinned SVG renderer gives this artwork,
/// parsed by the same `usvg` document model that rasterises it. `None` means
/// the artwork cannot be measured and is treated as square.
fn mark_aspect_ratio(artwork: &[u8]) -> Option<f32> {
    let tree = usvg::Tree::from_data(artwork, &usvg::Options::default()).ok()?;
    let size = tree.size();
    ratio(size.width(), size.height())
}

fn ratio(width: f32, height: f32) -> Option<f32> {
    (width.is_finite() && height.is_finite() && width > NO_RATIO && height > NO_RATIO)
        .then(|| width / height)
        .filter(|ratio| ratio.is_finite())
}

fn product_logo_path(assets: &dyn AssetSource, cx: &App) -> &'static str {
    let path = match cx.theme().mode {
        ThemeMode::Dark => "product-dark.svg",
        ThemeMode::Light => "product-light.svg",
    };
    if matches!(assets.load(path), Ok(Some(_))) {
        path
    } else {
        "product.svg"
    }
}

pub struct Assets {
    artwork: Vec<(&'static str, &'static [u8])>,
}

impl Assets {
    /// Include every compiled board, even when disabled in Settings. Explicit
    /// artwork order preserves legacy catalogs without coupling it to tabs.
    pub fn new(
        product: &'static [(&'static str, &'static [u8])],
        boards: &[crate::BoardRegistration],
    ) -> Self {
        let mut declarations = boards
            .iter()
            .map(|board| board.artwork())
            .collect::<Vec<_>>();
        declarations.sort_by_key(|artwork| artwork.order());
        let artwork = product
            .iter()
            .copied()
            .chain(
                declarations
                    .iter()
                    .flat_map(|artwork| artwork.entries().iter().copied()),
            )
            .collect();
        Self { artwork }
    }
}

impl AssetSource for Assets {
    fn load(&self, path: &str) -> Result<Option<Cow<'static, [u8]>>> {
        match self.artwork.iter().find(|(name, _)| *name == path) {
            Some((_, bytes)) => Ok(Some(Cow::Borrowed(bytes))),
            None => gpui_kit::assets::Assets.load(path),
        }
    }

    fn list(&self, path: &str) -> Result<Vec<SharedString>> {
        let mut assets = gpui_kit::assets::Assets.list(path)?;
        assets.extend(
            self.artwork
                .iter()
                .filter(|(name, _)| name.starts_with(path))
                .map(|(name, _)| SharedString::from(*name)),
        );
        Ok(assets)
    }
}

#[cfg(test)]
mod tests {
    use super::{
        Assets, DARK_MARK_TONE, LIGHT_MARK_TONE, LogoStyle, MarkDrawing, ProductLogo,
        contained_mark_size, current_logo, logo_element, mark_aspect_ratio, mark_drawing,
        product_logo_path, toolbar_logo_size,
    };
    use gpui_kit::component::{Theme, ThemeMode};
    use gpui_kit::test::TestWindowExt as _;
    use gpui_kit::{
        AppContext as _, AssetSource as _, Context, IntoElement, ParentElement as _, Render,
        Styled as _, TestAppContext, Window, div, px, size,
    };

    const TALL_MARK: &[u8] =
        br#"<svg xmlns="http://www.w3.org/2000/svg" width="100" height="200"/>"#;
    const WIDE_MARK: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"/>"#;
    const MIXED_UNIT_MARK: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="50%" height="100%" viewBox="0 0 100 200"/>"#;

    #[test]
    fn a_mark_keeps_the_proportions_of_its_parsed_document() {
        assert_eq!(
            mark_aspect_ratio(
                br#"<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"/>"#
            ),
            Some(1.)
        );
        assert_eq!(mark_aspect_ratio(TALL_MARK), Some(0.5));
        assert_eq!(mark_aspect_ratio(WIDE_MARK), Some(2.));
        assert_eq!(
            mark_aspect_ratio(
                br#"<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" viewBox="0 0 10 20"/>"#
            ),
            Some(0.5)
        );
        assert_eq!(mark_aspect_ratio(MIXED_UNIT_MARK), Some(0.25));
        assert_eq!(mark_aspect_ratio(b"not an svg"), None);
    }

    #[test]
    fn a_tall_or_wide_mark_is_contained_in_the_square_slot() {
        assert_eq!(
            contained_mark_size(px(28.), Some(0.5)),
            size(px(14.), px(28.))
        );
        assert_eq!(
            contained_mark_size(px(28.), Some(2.)),
            size(px(28.), px(14.))
        );
        assert_eq!(contained_mark_size(px(28.), None), size(px(28.), px(28.)));
        assert_eq!(
            contained_mark_size(px(28.), Some(0.)),
            size(px(28.), px(28.))
        );
    }

    struct MarkRoot;

    impl Render for MarkRoot {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            div().size(px(28.)).child(logo_element(
                "product-dark.svg",
                MarkDrawing::Mask(DARK_MARK_TONE),
                Some(TALL_MARK),
                px(28.),
            ))
        }
    }

    #[gpui_kit::test]
    fn a_tall_masked_mark_lays_out_inside_its_square_slot(cx: &mut TestAppContext) {
        let window = cx.open_window(size(px(28.), px(28.)), |_, _| MarkRoot);
        for _ in 0..3 {
            cx.update_window(*window, |_, window, cx| window.render_frame(cx))
                .unwrap();
            cx.run_until_parked();
        }
        let bounds = cx
            .update_window(*window, |_, window, _| {
                window.find("product-mark-artwork").bounds()
            })
            .unwrap();
        assert_eq!(bounds.size, size(px(14.), px(28.)));
        assert!(bounds.left() >= px(0.) && bounds.right() <= px(28.));
        assert!((bounds.center().x - px(14.)).abs() <= px(1.));
    }

    #[test]
    fn default_logo_draws_themed_marks_as_tinted_masks_and_keeps_product_svg_colours() {
        assert_eq!(ProductLogo::default(), ProductLogo::DEFAULT);
        assert_eq!(ProductLogo::DEFAULT.style, LogoStyle::Mask);
        assert_eq!(ProductLogo::DEFAULT.size, 14.);
        let style = ProductLogo::DEFAULT.style;
        assert_eq!(
            mark_drawing("product-dark.svg", ThemeMode::Dark, style),
            MarkDrawing::Mask(DARK_MARK_TONE)
        );
        assert_eq!(
            mark_drawing("product-light.svg", ThemeMode::Light, style),
            MarkDrawing::Mask(LIGHT_MARK_TONE)
        );
        assert_eq!(
            mark_drawing("product.svg", ThemeMode::Dark, style),
            MarkDrawing::Image
        );
    }

    #[test]
    fn image_style_keeps_the_colours_of_every_mark() {
        for path in ["product.svg", "product-dark.svg", "product-light.svg"] {
            for mode in [ThemeMode::Dark, ThemeMode::Light] {
                assert_eq!(
                    mark_drawing(path, mode, LogoStyle::Image),
                    MarkDrawing::Image
                );
            }
        }
    }

    #[gpui_kit::test]
    fn toolbar_logo_size_follows_the_installed_configuration(cx: &mut TestAppContext) {
        cx.update(|cx| {
            assert_eq!(current_logo(cx), ProductLogo::DEFAULT);
            assert_eq!(toolbar_logo_size(cx), px(14.));
            cx.set_global(ProductLogo {
                style: LogoStyle::Image,
                size: 28.,
            });
            assert_eq!(current_logo(cx).style, LogoStyle::Image);
            assert_eq!(toolbar_logo_size(cx), px(28.));
        });
    }

    #[gpui_kit::test]
    fn product_logo_tracks_theme_changes_with_distinct_cache_paths(cx: &mut TestAppContext) {
        const ARTWORK: &[(&str, &[u8])] = &[
            ("product.svg", b"compatibility"),
            ("product-dark.svg", b"dark logo"),
            ("product-light.svg", b"light logo"),
            ("product-light.svg", b"shadowed light logo"),
        ];
        let assets = Assets::new(ARTWORK, &[]);
        cx.update(|cx| {
            gpui_kit::init(cx);
            for (mode, expected_path, expected_bytes) in [
                (ThemeMode::Dark, "product-dark.svg", b"dark logo".as_slice()),
                (
                    ThemeMode::Light,
                    "product-light.svg",
                    b"light logo".as_slice(),
                ),
                (ThemeMode::Dark, "product-dark.svg", b"dark logo".as_slice()),
            ] {
                Theme::change(mode, None, cx);
                let path = product_logo_path(&assets, cx);
                assert_eq!(path, expected_path);
                assert_eq!(assets.load(path).unwrap().unwrap().as_ref(), expected_bytes);
            }
        });
    }

    #[gpui_kit::test]
    fn product_logo_falls_back_when_the_active_variant_is_not_registered(cx: &mut TestAppContext) {
        const UNTHEMED: &[(&str, &[u8])] = &[("product.svg", b"unchanged product")];
        const DARK_ONLY: &[(&str, &[u8])] = &[
            ("product.svg", b"compatibility"),
            ("product-dark.svg", b"dark logo"),
        ];
        cx.update(|cx| {
            gpui_kit::init(cx);
            for mode in [ThemeMode::Light, ThemeMode::Dark] {
                Theme::change(mode, None, cx);
                let assets = Assets::new(UNTHEMED, &[]);
                let path = product_logo_path(&assets, cx);
                assert_eq!(path, "product.svg");
                assert_eq!(
                    assets.load(path).unwrap().unwrap().as_ref(),
                    b"unchanged product"
                );
            }
            Theme::change(ThemeMode::Light, None, cx);
            assert_eq!(
                product_logo_path(&Assets::new(DARK_ONLY, &[]), cx),
                "product.svg"
            );
        });
    }

    #[test]
    fn toolbar_artwork_is_embedded_and_kit_icons_still_load() {
        const ARTWORK: &[(&str, &[u8])] = &[("host/fixture.svg", b"host artwork")];
        for (path, bytes) in ARTWORK {
            assert_eq!(
                Assets::new(ARTWORK, &[])
                    .load(path)
                    .unwrap()
                    .unwrap()
                    .as_ref(),
                *bytes
            );
        }
        assert!(
            Assets::new(&[], &[])
                .load("icons/eye.svg")
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn product_first_match_wins_and_lists_keep_duplicates_before_missing_fallback() {
        const OVERRIDES: &[(&str, &[u8])] = &[
            ("logos/azure.svg", b"first"),
            ("logos/azure.svg", b"second"),
            ("icons/eye.svg", b"custom eye"),
        ];
        let assets = Assets::new(OVERRIDES, &[]);
        assert_eq!(
            assets.load("logos/azure.svg").unwrap().unwrap().as_ref(),
            b"first"
        );
        assert_eq!(
            assets.load("icons/eye.svg").unwrap().unwrap().as_ref(),
            b"custom eye"
        );
        assert!(assets.load("missing/step11.svg").is_err());
        let kit = gpui_kit::assets::Assets.list("icons/").unwrap();
        let icons = assets.list("icons/").unwrap();
        assert_eq!(&icons[..kit.len()], kit.as_slice());
        assert_eq!(icons.last().unwrap().as_ref(), "icons/eye.svg");
        let logos = assets.list("logos/").unwrap();
        assert_eq!(&logos[..2], &["logos/azure.svg", "logos/azure.svg"]);
        assert_eq!(logos.len(), 2);
    }
}
