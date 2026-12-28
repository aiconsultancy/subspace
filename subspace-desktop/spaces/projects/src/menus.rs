//! The Space's own menus: the view menu, which stands in for what the
//! navigator does not list, and the documents the tab strip has no room for.
//! Both use the shared filterable menu, and are kept while they are open as
//! the initiative picker is.

use gpui_kit::component::Disableable as _;
use gpui_kit::{AnyElement, App, Context, Entity, Window};
use subspace_framework::dashboard::action::{Intent, icon_button, menu_button};
use subspace_framework::dashboard::menu::{Menu, MenuContents, MenuEvent, MenuOption};
use subspace_framework::lucide::IconName;

use crate::{
    ProjectSection, Projects, documents::OpenDocument, navigation::Destination::Page,
    view::project_label,
};

const VIEW: &str = "projects-view";
const MORE_DOCUMENTS: &str = "projects-more-documents";
/// Before a project's ID in the view menu's values, whose others are sections.
const PROJECT: &str = "project:";

/// The toolbar's view control, named after the section that shows.
pub(crate) fn view_button(this: &Projects, cx: &mut Context<Projects>) -> AnyElement {
    let shown = this.shown_section();
    let button = menu_button("projects-view-button", shown.icon(), shown.label(), false)
        .accessibility_label(format!("View: {}", shown.label()))
        .disabled(this.editing_held())
        .on_click(cx.listener(|this, _, window, cx| {
            let contents = view_contents(this, cx);
            let menu = open(this, VIEW, contents, window, cx);
            follow(this, menu, window, cx, |this, value, _, cx| {
                if let Some(id) = value.strip_prefix(PROJECT) {
                    this.select(id, cx);
                } else if let Some(section) = ProjectSection::from_key(value) {
                    this.show_page(Page(section), cx);
                }
            });
        }));
    this.menu_anchors.trigger(VIEW, button, cx)
}

/// The open project's sections, then the projects while no navigator lists
/// them, with the section and the project that show checked.
fn view_contents(this: &Projects, cx: &App) -> MenuContents {
    let shown = this.shown_section();
    let sections = this
        .sections()
        .map(|section| MenuOption::new(section.key(), section.label()).checked(section == shown));
    if this.shown_docks(cx).navigator {
        return MenuContents::new("View", "Find a view", sections.collect());
    }
    let projects = this.visible_projects().map(|project| MenuOption {
        section: Some("Projects".into()),
        checked: this.selected.as_ref() == Some(&project.id),
        ..MenuOption::new(format!("{PROJECT}{}", project.id), project_label(project))
    });
    MenuContents::new(
        "View",
        "Find a view or project",
        sections.chain(projects).collect(),
    )
}

/// The tab strip's menu of the documents `held` out of it.
pub(crate) fn more_documents_button(
    this: &Projects,
    held: &[&OpenDocument],
    cx: &mut Context<Projects>,
) -> AnyElement {
    let options: Vec<_> = held
        .iter()
        .map(|document| MenuOption::new(document.row.id.clone(), document.title().to_owned()))
        .collect();
    let button = icon_button(
        "projects-more-documents-button",
        Intent::Quiet,
        IconName::ChevronDown,
        "More open documents",
    )
    .disabled(this.editing_held())
    .on_click(cx.listener(move |this, _, window, cx| {
        let contents = MenuContents::new("Open documents", "Find a document", options.clone());
        let menu = open(this, MORE_DOCUMENTS, contents, window, cx);
        follow(this, menu, window, cx, |this, id, _, cx| {
            this.show_document(id, cx);
        });
    }));
    this.menu_anchors.trigger(MORE_DOCUMENTS, button, cx)
}

/// Opens a menu at its trigger.
pub(crate) fn open(
    this: &Projects,
    anchor: &'static str,
    contents: MenuContents,
    window: &mut Window,
    cx: &mut Context<Projects>,
) -> Option<Entity<Menu>> {
    let anchor = this.menu_anchors.anchor(anchor, cx);
    this.menu_anchors.open(anchor, contents, window, cx)
}

/// Keeps the menu that opened until it closes, and hands `pick` the option
/// chosen in it.
pub(crate) fn follow(
    this: &mut Projects,
    menu: Option<Entity<Menu>>,
    window: &Window,
    cx: &mut Context<Projects>,
    pick: impl Fn(&mut Projects, &str, &mut Window, &mut Context<Projects>) + 'static,
) {
    let Some(menu) = menu else {
        return;
    };
    cx.subscribe_in(
        &menu,
        window,
        move |this, _, event: &MenuEvent, window, cx| {
            if matches!(event, MenuEvent::Query(_)) {
                return;
            }
            this.menu = None;
            if let MenuEvent::Pick(value) = event {
                pick(this, value, window, cx);
            }
            cx.notify();
        },
    )
    .detach();
    this.menu = Some(menu);
    cx.notify();
}
