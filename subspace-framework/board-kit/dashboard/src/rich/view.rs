//! Retained native rich-text state with the shared text-menu policy.

use std::sync::{Arc, Mutex};

use gpui_kit::base::{TextView, TextViewState, TextViewStyle};
use gpui_kit::component::menu::PopupMenuItem;
use gpui_kit::{
    AnyElement, App, ElementId, Entity, InteractiveElement, IntoElement, ParentElement, RenderOnce,
    SharedString, StyleRefinement, Styled, TestSupportExt as _, WeakEntity, Window, div,
};

use crate::row_menu::MenuChat;
use gpui_kit::base::StyledExt as _;

use super::{menu, native_state, passages::Passages, source_map::SourceMap};

pub(super) type Claim = Arc<dyn Fn(&str, &mut Window, &mut App) -> bool + Send + Sync>;
type Configure = Box<dyn FnOnce(TextView, RichTextContext) -> TextView>;
type MenuHost = Box<dyn FnOnce(AnyElement, RichTextContext, menu::Options, bool) -> AnyElement>;

mod owner;
use owner::retained_owner;

/// The native view's context for owner-supplied inline plugins. It holds a
/// weak view reference, so a plugin never retains the view which owns it.
// qual:allow(srp, god_struct) reason: "Weak plugin facade binds menu targeting, selection and find to the same native view without retaining its owner."
#[derive(Clone)]
pub struct RichTextContext {
    pub(super) state: WeakEntity<TextViewState>,
    target: Arc<Mutex<Option<String>>>,
    pub(super) fallback: Option<String>,
    menu_options: menu::Options,
    highlights: Vec<(std::ops::Range<usize>, gpui_kit::Hsla)>,
}

impl RichTextContext {
    /// A more specific inline block keeps the shared native menu and view selection.
    // qual:api - Consumed by app inline renderers through the Framework facade.
    pub fn text_menu<E>(
        &self,
        element: E,
        fallback: impl Into<String>,
        chat: MenuChat,
    ) -> gpui_kit::component::menu::ContextMenu<E>
    where
        E: gpui_kit::InteractiveElement + gpui_kit::ParentElement + gpui_kit::Styled,
    {
        let mut context = self.clone();
        context.fallback = Some(fallback.into());
        let mut options = self.menu_options.clone();
        options.chat = chat;
        super::menu::with_source(element, super::menu::Source::Rich(context), options)
    }

    /// Find backgrounds for a custom inline label, mapped through native source positions.
    // qual:api - Consumed by app crates through the Framework facade.
    pub fn source_highlights(
        &self,
        source: std::ops::Range<usize>,
        cx: &App,
    ) -> Vec<(std::ops::Range<usize>, gpui_kit::HighlightStyle)> {
        let Some(state) = self.state.upgrade() else {
            return Vec::new();
        };
        let text = state.read(cx).rendered_text();
        let Some(label) = text.range_for_source(source) else {
            return Vec::new();
        };
        self.highlights
            .iter()
            .filter_map(|(range, color)| {
                let start = range.start.max(label.start);
                let end = range.end.min(label.end);
                (start < end).then(|| {
                    (
                        start - label.start..end - label.start,
                        gpui_kit::HighlightStyle {
                            background_color: Some(*color),
                            ..Default::default()
                        },
                    )
                })
            })
            .collect()
    }

    /// Mark a custom inline link during its secondary mouse-down, before the
    /// containing text menu opens. With the GPUI Kit text patch enabled,
    /// Markdown links record their destinations automatically.
    pub fn mark_link(&self, url: impl Into<String>) {
        self.set_link(Some(url.into()));
    }

    pub(super) fn clear_link(&self) {
        self.set_link(None);
    }

    fn set_link(&self, url: Option<String>) {
        if let Ok(mut target) = self.target.lock() {
            *target = url;
        }
    }

    pub(super) fn take_link(&self) -> Option<String> {
        self.target
            .lock()
            .ok()
            .and_then(|mut target| target.take())
            .filter(|url| {
                subspace_core::text::safe_url(url).is_some()
                    || subspace_search::parse_link(url).is_some()
            })
    }
}

/// Shared rich text: native selection, a block-scoped menu and safe links.
/// Use `native` for additional Kit capabilities, and `menu(false)` when an
/// owner supplies a more specific context menu.
#[derive(IntoElement)]
pub struct RichText {
    id: ElementId,
    source: SharedString,
    map: SourceMap,
    passages: Option<Passages>,
    claim: Claim,
    configure: Vec<Configure>,
    style: StyleRefinement,
    menu_options: menu::Options,
    menu_host: Option<MenuHost>,
    menu: bool,
    fallback: Option<String>,
    state_provider: Option<native_state::Provider>,
}

// qual:allow(dry, boilerplate) reason: "The controlled wrapper forwards native capabilities while preserving shared menu and find ownership."
impl RichText {
    pub(super) fn new(id: ElementId, source: SharedString, claim: Claim) -> Self {
        Self {
            id,
            source,
            map: SourceMap::default(),
            passages: None,
            claim,
            configure: Vec::new(),
            style: StyleRefinement::default(),
            menu_options: menu::Options::new(MenuChat::Offered),
            menu_host: None,
            menu: true,
            fallback: None,
            state_provider: None,
        }
    }

    pub(super) fn made_from(mut self, map: SourceMap) -> Self {
        self.map = map;
        self
    }

    /// Replaces the owner's link handler, keeping the prepared text and its
    /// passage map. Return false to leave a link to the shared link policy.
    pub fn claim_links(
        mut self,
        claim: impl Fn(&str, &mut Window, &mut App) -> bool + Send + Sync + 'static,
    ) -> Self {
        self.claim = Arc::new(claim);
        self
    }

    /// Marks passages of the text and offers something for the one that a
    /// person selects. Only [`super::rich_text_prevalidated`] knows the way
    /// from its text to the Markdown that passages are of. The marks show
    /// where Find in page reaches the text, as it does in every Space.
    pub fn passages(mut self, passages: Passages) -> Self {
        self.passages = Some(passages);
        self
    }

    /// Reuses native state retained by a virtualised view when its row remounts.
    // qual:api — consumed by Channels through the Framework facade.
    pub fn state_from(
        mut self,
        provider: impl FnOnce(&Window, &App) -> Option<Entity<TextViewState>> + 'static,
    ) -> Self {
        self.state_provider = Some(Box::new(provider));
        self
    }

    /// Configure the real Kit view without hiding its remaining capabilities.
    pub fn native(
        mut self,
        configure: impl FnOnce(TextView, RichTextContext) -> TextView + 'static,
    ) -> Self {
        self.configure.push(Box::new(configure));
        self
    }

    pub fn style(self, style: TextViewStyle) -> Self {
        self.native(move |view, _| view.style(style))
    }

    /// Explicitly replace the default text menu with an owner's menu.
    pub fn menu(mut self, enabled: bool) -> Self {
        self.menu = enabled;
        self
    }

    pub fn scrollable(self, enabled: bool) -> Self {
        self.native(move |view, _| view.scrollable(enabled))
    }

    pub fn chat(mut self, chat: MenuChat) -> Self {
        self.menu_options.chat = chat;
        self
    }

    /// Enclose the selectable text in a larger region that owns its native menu.
    /// The menu retains selection and link context from the text itself.
    pub fn menu_host<E>(mut self, wrap: impl FnOnce(AnyElement) -> E + 'static) -> Self
    where
        E: InteractiveElement + IntoElement + ParentElement + Styled + 'static,
    {
        self.menu_host = Some(Box::new(move |text, context, options, menu| {
            menu::wrap(wrap(text), context, options, menu)
        }));
        self
    }

    /// Place a contextual action before the shared text commands.
    pub fn menu_action(mut self, item: impl Fn() -> PopupMenuItem + Send + Sync + 'static) -> Self {
        self.menu_options.leading = Some(Arc::new(item));
        self
    }

    /// Supply the safe displayed block text when the owner already has it.
    pub fn copy_text(mut self, text: impl Into<String>) -> Self {
        self.fallback = Some(text.into());
        self
    }
}

impl Styled for RichText {
    fn style(&mut self) -> &mut StyleRefinement {
        &mut self.style
    }
}

impl RenderOnce for RichText {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let scope = crate::find_in_page::current(cx);
        let pooled =
            native_state::existing_state(self.state_provider, &self.id, scope.as_ref(), window, cx);
        let owner = retained_owner(&self.id, &self.source, pooled, window, cx);
        let state = owner.read(cx).state.clone();
        if let Some(scope) = &scope {
            scope.session.update(cx, |session, cx| {
                session.rich(&self.id, &state, scope.identity.clone(), cx)
            });
        }
        state.update(cx, |state, cx| state.set_text(&self.source, cx));
        let passages = self.passages.map(|passages| {
            let text = super::passages::MappedText {
                state: state.clone(),
                source: self.source,
                map: self.map,
            };
            passages.draw(&self.id, text, window, cx)
        });
        let highlights = highlighted(&self.id, scope.as_ref(), passages.as_ref(), cx);
        let context = RichTextContext {
            state: state.downgrade(),
            target: owner.read(cx).target.clone(),
            fallback: self.fallback,
            menu_options: self.menu_options.clone(),
            highlights,
        };
        let view = native_view(&state, scope.as_ref(), passages.as_ref(), cx);
        let view = configure_view(view, self.configure, &context, self.claim);
        let root = div()
            .id(ElementId::Name(format!("rich-menu-{:?}", self.id).into()))
            .refine_style(&self.style)
            .child(view);
        let root = match passages {
            Some(passages) => passages.around(root, window, cx),
            None => root,
        }
        .test_support();
        match self.menu_host {
            Some(host) => {
                let text =
                    crate::find_in_page::scope::measured(scope, self.id, root.into_any_element());
                host(
                    text.into_any_element(),
                    context,
                    self.menu_options,
                    self.menu,
                )
            }
            None => {
                let root = menu::wrap(root, context, self.menu_options, self.menu);
                crate::find_in_page::scope::measured(scope, self.id, root).into_any_element()
            }
        }
    }
}

fn highlighted(
    id: &ElementId,
    scope: Option<&crate::find_in_page::scope::Scope>,
    passages: Option<&super::passages::Drawn>,
    cx: &mut App,
) -> Vec<(std::ops::Range<usize>, gpui_kit::Hsla)> {
    scope.map_or_else(Vec::new, |scope| {
        let marks = passages.map_or_else(Vec::new, |passages| passages.colors.clone());
        scope.session.update(cx, |session, cx| {
            session.mark(id, scope.identity.as_ref(), marks, cx)
        })
    })
}

fn native_view(
    state: &Entity<TextViewState>,
    scope: Option<&crate::find_in_page::scope::Scope>,
    passages: Option<&super::passages::Drawn>,
    cx: &App,
) -> TextView {
    let mut view = TextView::new(state);
    if let Some(scroll) = scope.and_then(|scope| scope.scroll.clone()) {
        view = view.on_reveal(move |bounds, window, _| {
            crate::find_in_page::scope::reveal(&scroll, bounds, window)
        });
    }
    if passages.is_some_and(|text| text.over_mark(cx)) {
        view = view.cursor_pointer();
    }
    view
}

fn configure_view(
    mut view: TextView,
    configure: Vec<Configure>,
    context: &RichTextContext,
    claim: Claim,
) -> TextView {
    view = view.selectable(true);
    for configure in configure {
        view = configure(view, context.clone());
    }
    #[cfg(feature = "gpui-kit-text-patch")]
    {
        let context = context.clone();
        view = view.on_context_link(move |url| context.mark_link(url.to_string()));
    }
    view.on_link_click(move |url, event, window, cx| {
        if super::activates_link(event) && !claim(url, window, cx) {
            super::follow_link(url, window, cx);
        }
    })
    .image_source(|uri| super::image_source(&uri.to_string()))
}

#[cfg(test)]
#[path = "context_tests.rs"]
mod tests;
