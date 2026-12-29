//! The Projects workspace: the navigator, the pane with what is open in it, and
//! the inspector.

mod actions;
mod inspector;
pub(crate) mod linked_issues;
mod milestones;
mod navigator;
mod overview;
mod tabs;
#[cfg(test)]
pub(crate) mod tests;
mod timeline;
mod toolbar;

pub(crate) use navigator::project_label;
pub(crate) use overview::section;

use chrono::NaiveDate;
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, Div, FontWeight, InteractiveElement as _, IntoElement, KeyContext,
    ParentElement as _, Pixels, Render, StatefulInteractiveElement as _, Styled as _,
    TestSupportExt as _, Window, div, px,
};
use subspace_api_client::initiatives::{NO_MEMBERSHIPS, not_a_member};
use subspace_framework::dashboard::{
    DASHBOARD_CONTEXT, Dashboard as _, Tokens,
    action::{Intent, action_button},
    feedback, find_in_page, rich,
    row_menu::MenuChat,
    workspace,
};
use subspace_framework::lucide::IconName;

use crate::{ProjectSection, Projects, Record, editor, navigation::Shown};

/// The narrowest a fact in the page, or a stage of the project, gets.
const FACT_MIN_WIDTH: Pixels = px(96.);

impl Render for Projects {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.width = f32::from(window.viewport_size().width);
        self.follow_account(cx);
        self.close_expired_menu(window, cx);
        self.restore_milestone_scroll();
        self.follow_comments(cx);
        let tokens = Tokens::current(cx);
        let docks = self.shown_docks(cx);
        let actions = actions::render(self, cx);
        let pane = workspace::Pane::new("projects-pane")
            .tabs(tabs::render(self, window, cx))
            .toolbar(toolbar::render(self, cx).trailing(actions))
            .child(content(self, &tokens, cx));
        let workspace = workspace::Workspace::new("projects-workspace")
            .when(docks.navigator, |workspace| {
                workspace.navigator(navigator::render(self, cx))
            })
            .when(docks.inspector, |workspace| {
                workspace.inspector(inspector::render(self, &tokens, cx))
            })
            .pane(pane);
        let mut context = KeyContext::new_with_defaults(cx.platform_info().os);
        context.add(DASHBOARD_CONTEXT);
        context.add(Self::ID);
        v_flex()
            .key_context(context)
            .track_focus(&self.focus)
            .size_full()
            .relative()
            .bg(tokens.bg)
            .text_color(tokens.fg)
            .child(Self::measure_beside(cx))
            .child(workspace)
            .children(self.menu_anchors.view())
            .children(editor::render(self, &tokens, cx))
            .children(crate::members::render(self, &tokens, cx))
    }
}

/// What the pane shows.
fn content_body(this: &Projects, tokens: &Tokens, cx: &mut Context<Projects>) -> AnyElement {
    if let Shown::Document(document) = this.shown() {
        return crate::documents::page::render(this, document, tokens, cx);
    }
    if let Some(record) = this.visible_record() {
        return record_body(this, record, tokens, cx);
    }
    if let Some(Err(error)) = &this.record {
        return failure(&error.to_string(), tokens, cx);
    }
    if (this.selected.is_some() && this.record_task.is_some())
        || (this.projects.is_none()
            && (this.directory_task.is_some() || this.initiatives.read(cx).reading()))
    {
        return feedback::loading_line(tokens, "projects-loading", "Loading projects…")
            .into_any_element();
    }
    match &this.projects {
        Some(Err(error)) => failure(&error.to_string(), tokens, cx),
        _ if this.initiative_hidden => {
            if not_a_member(
                subspace_api_client::capabilities(),
                this.initiatives.read(cx),
            ) {
                div()
                    .text_color(tokens.muted)
                    .child(NO_MEMBERSHIPS)
                    .into_any_element()
            } else {
                failure("Initiatives are unavailable.", tokens, cx)
            }
        }
        _ => div()
            .text_color(tokens.muted)
            .child("No projects in this initiative.")
            .into_any_element(),
    }
}

fn content(this: &Projects, tokens: &Tokens, cx: &mut Context<Projects>) -> AnyElement {
    let body = content_body(this, tokens, cx);
    let (id, scroll) = scroll_state(this);
    v_flex()
        .id(id)
        .size_full()
        .min_h_0()
        .overflow_y_scroll()
        .track_scroll(scroll)
        .child(find_in_page::scroll(
            scroll.clone(),
            h_flex().w_full().justify_center().child(
                v_flex()
                    .id("projects-record-column")
                    .test_support()
                    .w_full()
                    .min_w_0()
                    .max_w(px(workspace::READING_WIDTH_PX))
                    .px(workspace::text_edge(tokens))
                    .py_5()
                    .gap_4()
                    .child(body),
            ),
        ))
        .into_any_element()
}

pub(crate) fn scroll_state(this: &Projects) -> (&'static str, &gpui_kit::ScrollHandle) {
    let milestones = &this.milestone_pages;
    match this.shown() {
        Shown::Milestone(_) => ("project-milestone-detail-scroll", &milestones.detail_scroll),
        Shown::Document(document) => ("project-document-reader-scroll", &document.scroll),
        Shown::Section(ProjectSection::Overview) => {
            ("project-overview-scroll", &milestones.overview_scroll)
        }
        Shown::Section(ProjectSection::Milestones) => {
            ("project-milestones-scroll", &milestones.list_scroll)
        }
        Shown::Section(ProjectSection::Documents) => {
            ("project-documents-scroll", &milestones.documents_scroll)
        }
        Shown::Section(ProjectSection::Evidence) => {
            ("project-evidence-scroll", &this.evidence.scroll)
        }
    }
}

pub(crate) fn failure(message: &str, tokens: &Tokens, cx: &Context<Projects>) -> AnyElement {
    v_flex()
        .gap_2()
        .child(div().text_color(tokens.muted).child(message.to_owned()))
        .child(
            h_flex().child(
                action_button(
                    "projects-retry",
                    Intent::Neutral,
                    Some(IconName::RotateCw),
                    "Reload",
                )
                .on_click(cx.listener(|this, _, window, cx| this.reload(window, cx))),
            ),
        )
        .into_any_element()
}

fn record_body(
    this: &Projects,
    record: &Record,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> AnyElement {
    let project = &record.project;
    if let Shown::Milestone(detail) = this.shown() {
        return milestones::detail(this, detail, &project.name, tokens, cx);
    }
    let initiative_name = project
        .initiative
        .as_ref()
        .map(|item| item.name.clone())
        .or_else(|| {
            let membership = this.initiatives.read(cx).selected()?;
            (project.initiative_id.as_ref() == Some(&membership.id))
                .then(|| membership.name.clone())
        });
    v_flex()
        .gap_5()
        .child(
            v_flex()
                .gap_1()
                .child(heading(project.name.clone(), tokens))
                .children(
                    (this.section != ProjectSection::Evidence)
                        .then_some(initiative_name)
                        .flatten()
                        .map(|name| div().text_color(tokens.muted).child(name)),
                ),
        )
        .children(
            (!this.shown_docks(cx).inspector)
                .then(|| page_facts(overview::properties(project), tokens)),
        )
        .children(
            (this.section != ProjectSection::Evidence).then(|| overview::stages(project, tokens)),
        )
        .child(match this.section {
            ProjectSection::Overview => overview::render(this, record, tokens, cx),
            ProjectSection::Milestones => milestones::render(this, record, tokens, cx),
            ProjectSection::Documents => crate::documents::render(this, tokens, cx),
            ProjectSection::Evidence => crate::evidence::view::render(this, tokens, cx),
        })
        .into_any_element()
}

/// The name of the project, milestone or document the pane shows.
pub(crate) fn heading(name: String, tokens: &Tokens) -> Div {
    div()
        .text_xl()
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(tokens.fg_strong)
        .child(name)
}

/// Keep the properties in the page while the inspector does not show them.
pub(crate) fn page_facts(
    properties: impl IntoIterator<Item = (&'static str, String)>,
    tokens: &Tokens,
) -> impl IntoElement {
    h_flex()
        .id("page-facts")
        .test_support()
        .flex_wrap()
        .gap_x_7()
        .gap_y_3()
        .py_3()
        .border_y_1()
        .border_color(tokens.line)
        .children(properties.into_iter().map(|(label, value)| {
            v_flex()
                .min_w(FACT_MIN_WIDTH)
                .gap_1()
                .child(div().text_sm().text_color(tokens.muted).child(label))
                .child(div().text_color(tokens.fg_strong).child(value))
        }))
}

fn prose(id: &str, value: &str) -> AnyElement {
    div()
        .w_full()
        .max_w(px(workspace::READING_WIDTH_PX))
        .child(rich::rich_text(id.to_owned(), rich::Format::Markdown, value).chat(MenuChat::Off))
        .into_any_element()
}

pub(crate) fn date_label(value: Option<&str>) -> String {
    value.map_or_else(
        || "—".into(),
        |date| {
            NaiveDate::parse_from_str(date, "%Y-%m-%d").map_or_else(
                |_| date.to_owned(),
                |day| day.format("%-d %b %Y").to_string(),
            )
        },
    )
}
