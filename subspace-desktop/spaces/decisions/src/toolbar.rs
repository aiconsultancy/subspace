//! The pane's tab strip and toolbar. The tab strip names what is open: the
//! current view and, beside it, an opened decision. The toolbar leads with
//! the view menu while the navigator is hidden, then search and filters
//! together on one line. The count and actions trail. The dock switches are
//! the status bar's (`Dashboard::docks`).

use gpui_kit::component::{Icon, Sizable as _, h_flex, spinner::Spinner};
use gpui_kit::{
    ClickEvent, Context, InteractiveElement as _, IntoElement, ParentElement as _, Styled as _,
    div, px,
};
use subspace_api_client::decision_writes::DecisionReview;
use subspace_framework::dashboard::action::{Intent, action_button, icon_button, main_action};
use subspace_framework::dashboard::fields;
use subspace_framework::dashboard::icon_button::IconButton;
use subspace_framework::dashboard::tabs::{self, TabBar, TabSpec};
use subspace_framework::dashboard::toolbar_label::{self, ToolbarLabel};
use subspace_framework::dashboard::workspace;
use subspace_framework::dashboard::{Dashboard as _, Tokens};
use subspace_framework::lucide::IconName;

use crate::{Decisions, keys, menus, state};

const SEARCH_MAX_WIDTH_PX: f32 = 260.;

/// The list's tab, then the open decision's, which closes.
pub(crate) fn open_tabs(this: &Decisions, cx: &mut Context<Decisions>) -> TabBar {
    let view = this.choice.view;
    let bar = tabs::pane_tab_bar("decisions-open-tabs")
        .selected_index(usize::from(this.shown_page().is_some()))
        .child(tabs::tab(TabSpec::new(view.label(), view.icon())))
        .on_click(cx.listener(|this, index: &usize, _, cx| this.show_tab(*index, cx)));
    match &this.page {
        Some(page) => bar.child(
            tabs::tab(TabSpec::new(page.title.clone(), IconName::Scale))
                .aria_label(format!("Decision: {}", page.title))
                .on_close(cx.listener(|this, _: &ClickEvent, window, cx| {
                    this.close_page(window, cx);
                })),
        ),
        None => bar,
    }
}

pub(crate) fn render(this: &Decisions, cx: &mut Context<Decisions>) -> workspace::Toolbar {
    if let Some(page) = this.shown_page() {
        return crate::page::controls::toolbar(this, page, cx);
    }
    let mut toolbar = workspace::Toolbar::new("decisions-toolbar");
    // The navigator holds the views; hidden, they stay one menu away.
    if !this.docks.navigator {
        toolbar = toolbar.leading(menus::view_button(this, cx));
    }
    let filters = h_flex()
        .flex_1()
        .min_w_0()
        .gap_1()
        .child(search_field(this, cx))
        .children(menus::tag_button(this, cx))
        .children(menus::assignee_button(this, cx));
    toolbar = toolbar.leading(filters);
    if let Some(status) = list_status(this, cx) {
        toolbar = toolbar.trailing(status);
    }
    trailing_actions(toolbar, this, cx)
}

fn list_status(this: &Decisions, cx: &Context<Decisions>) -> Option<impl IntoElement> {
    let loading = this.search_pending() || this.listing.loading();
    let search_changed = this.query != this.listing.query;
    let text = if loading {
        match this.listing.status {
            _ if this.search_pending() || search_changed => "Searching…",
            state::Status::LoadingPage => "Loading page…",
            _ if this.listing.items.is_some() => "Refreshing…",
            _ => "Loading…",
        }
        .to_owned()
    } else if search_changed && this.listing.items.is_some() {
        "Previous results".to_owned()
    } else {
        state::count_line(&this.listing)?
    };
    let tokens = Tokens::current(cx);
    Some(
        h_flex()
            .children(loading.then(|| Spinner::new().small().color(tokens.muted)))
            .child(toolbar_label::label(
                "decisions-count",
                ToolbarLabel {
                    icon: (!loading && !search_changed).then(|| Icon::from(IconName::Scale)),
                    accessible: text.clone().into(),
                    text: text.into(),
                },
                cx,
            )),
    )
}

fn trailing_actions(
    mut toolbar: workspace::Toolbar,
    this: &Decisions,
    cx: &mut Context<Decisions>,
) -> workspace::Toolbar {
    let can_review = this.review_item().is_some();
    if can_review && this.can_author() {
        toolbar = toolbar.trailing(new_decision(false, cx));
    }
    toolbar = toolbar.trailing(refresh(cx));
    if this
        .review_item()
        .is_some_and(|item| !item.has_choices && this.can_answer(item))
    {
        return toolbar.trailing(
            main_action("decisions-accept", IconName::Check, "Accept").on_click(cx.listener(
                |this, _, window, cx| {
                    this.review_decision(DecisionReview::Accept, window, cx);
                },
            )),
        );
    }
    if !can_review && this.can_author() {
        toolbar = toolbar.trailing(new_decision(true, cx));
    }
    toolbar
}

pub(crate) fn refresh(cx: &Context<Decisions>) -> IconButton {
    icon_button(
        "decisions-refresh",
        Intent::Quiet,
        IconName::RefreshCw,
        "Refresh",
    )
    .on_click(cx.listener(|this, _, window, cx| this.reload(window, cx)))
}

fn new_decision(primary: bool, cx: &Context<Decisions>) -> IconButton {
    let button = if primary {
        main_action("decisions-new", IconName::Plus, "New decision")
    } else {
        action_button(
            "decisions-new",
            Intent::Neutral,
            Some(IconName::Plus),
            "New decision",
        )
    };
    button.on_click(cx.listener(|this, _, window, cx| this.new_decision(false, window, cx)))
}

/// Typing searches IDs and text after a short pause; Enter or Escape
/// returns to the list.
fn search_field(this: &Decisions, cx: &Context<Decisions>) -> impl IntoElement {
    let search = fields::toolbar_search(&this.search, "Search decisions", cx);
    div()
        .key_context(keys::SEARCH_CONTEXT)
        .flex_1()
        .min_w_0()
        .max_w(px(SEARCH_MAX_WIDTH_PX))
        .child(search.id("decisions-search"))
}
