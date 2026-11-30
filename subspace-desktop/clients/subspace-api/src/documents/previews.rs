//! The live card shown beside a document reference and its passive hover preview.

mod cache;

use std::rc::Rc;

use gpui_kit::component::{ActiveTheme as _, Icon, h_flex, v_flex};
use gpui_kit::{
    AnyElement, AnyView, App, AppContext as _, Context, Div, Entity, FontWeight,
    InteractiveElement as _, IntoElement, ParentElement as _, Render, RenderOnce,
    StatefulInteractiveElement as _, Styled as _, Subscription, TestSupportExt as _, Window, div,
    rems,
};
use subspace_framework::dashboard::action::card_button;
use subspace_framework::dashboard::density::REFERENCE_REM;
use subspace_framework::dashboard::reference_card::{self, Treatment};
use subspace_framework::dashboard::{Tokens, panel::IconName};

use super::DocumentLink;

const TILE_WIDTH: f32 = 368. / REFERENCE_REM;
const TILE_LINES: f32 = 35. / REFERENCE_REM;

type Open = Rc<dyn Fn(&DocumentLink, &mut Window, &mut App)>;

/// A wrapping row for issue and decision prose, in the order the links appear.
pub fn row(
    id: &str,
    links: Vec<DocumentLink>,
    open: impl Fn(&DocumentLink, &mut Window, &mut App) + 'static,
) -> Option<AnyElement> {
    if links.is_empty() {
        return None;
    }
    let open: Open = Rc::new(open);
    Some(
        h_flex()
            .w_full()
            .min_w_0()
            .mt_1()
            .gap_2()
            .items_start()
            .flex_wrap()
            .children(links.into_iter().map(|link| Card {
                id: format!("{id}:document-tile:{}", link.label()),
                link,
                open: open.clone(),
            }))
            .into_any_element(),
    )
}

/// A card for the message that owns this reference in Channels.
pub fn tile(
    id: String,
    link: DocumentLink,
    open: impl Fn(&DocumentLink, &mut Window, &mut App) + 'static,
) -> AnyElement {
    Card {
        id,
        link,
        open: Rc::new(open),
    }
    .into_any_element()
}

#[derive(Clone, IntoElement)]
struct Card {
    id: String,
    link: DocumentLink,
    open: Open,
}

impl RenderOnce for Card {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let cache = cache::shared(cx);
        let view = window.use_keyed_state(self.id.clone(), cx, |_, cx| TileView {
            _observation: cx.observe(&cache, |_, _, cx| cx.notify()),
            cache,
            card: self.clone(),
        });
        view.update(cx, |view, _| view.card = self);
        view
    }
}

struct TileView {
    card: Card,
    cache: Entity<cache::Cache>,
    _observation: Subscription,
}

impl Render for TileView {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let card = self.card.clone();
        let tokens = Tokens::current(cx);
        let view = self.cache.read(cx).get(&card.link);
        let label = card.link.label();
        let name = format!("Open {label} · {}", view.title());
        let contents = h_flex()
            .w_full()
            .min_w_0()
            .h(rems(TILE_LINES))
            .gap_2p5()
            .child(key(label, &tokens, cx))
            .child(
                v_flex()
                    .flex_1()
                    .min_w_0()
                    .gap_0p5()
                    .child(title_line(view.title(), &tokens))
                    .child(
                        div()
                            .truncate()
                            .text_size(tokens.caption_size())
                            .text_color(tokens.muted)
                            .child(view.excerpt()),
                    ),
            );
        let (link, open) = (card.link.clone(), card.open);
        let button = card_button(format!("{}:open", card.id), name, contents)
            .min_w_0()
            .on_click(move |_, window, cx| open(&link, window, cx));
        let surface = reference_card::surface(button, Treatment::Outline, &tokens, cx);
        fetch(&self.cache, &card.link, cx);
        div()
            .id(card.id)
            .test_support()
            .flex_shrink_0()
            .w(rems(TILE_WIDTH))
            .max_w_full()
            .min_w_0()
            .tooltip(move |_, cx| document_tooltip(&card.link, cx))
            .child(surface)
    }
}

fn fetch(cache: &Entity<cache::Cache>, link: &DocumentLink, cx: &mut App) {
    let cache = cache.clone();
    let link = link.clone();
    cx.defer(move |cx| cache.update(cx, |cache, cx| cache.request(link, cx)));
}

fn key(label: String, tokens: &Tokens, cx: &App) -> Div {
    h_flex()
        .flex_shrink_0()
        .gap_1p5()
        .text_color(tokens.muted)
        .text_size(tokens.caption_size())
        .font_family(cx.theme().mono_font_family.clone())
        .child(Icon::from(IconName::FileText).size(tokens.secondary_size()))
        .child(label)
}

fn title_line(title: String, tokens: &Tokens) -> Div {
    div()
        .min_w_0()
        .truncate()
        .text_size(tokens.secondary_size())
        .font_weight(FontWeight::MEDIUM)
        .text_color(tokens.fg_strong)
        .child(title)
}

struct DocumentTooltip {
    link: DocumentLink,
    cache: Entity<cache::Cache>,
    _observation: Subscription,
}

/// A passive preview shared by live cards and inline references in Channels.
pub fn document_tooltip(link: &DocumentLink, cx: &mut App) -> AnyView {
    let cache = cache::shared(cx);
    cx.new(|cx| DocumentTooltip {
        link: link.clone(),
        _observation: cx.observe(&cache, |_, _, cx| cx.notify()),
        cache,
    })
    .into()
}

impl Render for DocumentTooltip {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        let view = self.cache.read(cx).get(&self.link);
        let body = v_flex()
            .w(rems(TILE_WIDTH))
            .gap_1p5()
            .whitespace_normal()
            .child(key(self.link.label(), &tokens, cx))
            .child(div().font_weight(FontWeight::SEMIBOLD).child(view.title()))
            .child(
                div()
                    .text_size(tokens.secondary_size())
                    .text_color(tokens.muted)
                    .child(view.excerpt()),
            );
        fetch(&self.cache, &self.link, cx);
        div()
            .id("document-reference-tooltip")
            .test_support()
            .role(gpui_kit::Role::Tooltip)
            .font_family(cx.theme().font_family.clone())
            .m_3()
            .child(reference_card::frame(body, Treatment::Outline, &tokens, cx))
    }
}
