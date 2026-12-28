//! The navigator: each project, and the open one's sections under it.

use gpui_kit::Context;
use subspace_api_client::projects::PlanningProject;
use subspace_framework::dashboard::workspace::{NavRow, Navigator};
use subspace_framework::lucide::IconName;

use crate::{ProjectSection, Projects, navigation::Destination::Page};

pub(super) fn render(this: &Projects, cx: &Context<Projects>) -> Navigator {
    let sections = this.navigator_has_sections(cx);
    let mut navigator = crate::favourites::view::section(this, Navigator::new("Projects"), cx);
    if this.visible_projects().next().is_some() {
        navigator = navigator.section("Projects");
    }
    for project in this.visible_projects() {
        let open = sections && this.selected.as_ref() == Some(&project.id) && !this.folded;
        navigator = navigator.row(project_row(this, project, sections, open, cx));
        if open {
            navigator = navigator.rows(
                this.sections()
                    .map(|section| section_row(this, section, cx)),
            );
        }
    }
    navigator
}

/// A project's row. It opens the project at its last section, and folds or
/// unfolds the sections of the one that is open.
fn project_row(
    this: &Projects,
    project: &PlanningProject,
    sections: bool,
    open: bool,
    cx: &Context<Projects>,
) -> NavRow {
    let id = project.id.clone();
    let selected = this.selected.as_ref() == Some(&id);
    let row = NavRow::new(format!("project:{id}"), project_label(project))
        .icon(IconName::Folder)
        .selected(selected && !open)
        .quiet(project.archived)
        .on_click(cx.listener(move |this, _, _, cx| {
            if this.selected.as_ref() != Some(&id) {
                this.select(&id, cx);
            } else if sections {
                this.folded = !this.folded;
                cx.notify();
            }
        }));
    if sections { row.expanded(open) } else { row }
}

fn section_row(this: &Projects, section: ProjectSection, cx: &Context<Projects>) -> NavRow {
    NavRow::new(
        format!("project-section:{}", section.key()),
        section.label(),
    )
    .icon(section.icon())
    .indent(1)
    .selected(this.shown_section() == section && !crate::favourites::view::on_show(this))
    .on_click(cx.listener(move |this, _, _, cx| this.show_page(Page(section), cx)))
}

/// A project's key and name, such as "NAV · Navigation console".
pub(crate) fn project_label(project: &PlanningProject) -> String {
    match &project.key {
        Some(key) => format!("{key} · {}", project.name),
        None => project.name.clone(),
    }
}
