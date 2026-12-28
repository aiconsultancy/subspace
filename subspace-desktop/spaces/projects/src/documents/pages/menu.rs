//! What a person may do with a document, in the menu of its row.

use gpui_kit::{App, Context, WeakEntity, Window};
use subspace_api_client::{
    documents::{DocumentPosition, ProjectDocument},
    projects::PlanningProject,
};
use subspace_framework::dashboard::row_menu::{GroupedMenu, MenuCommand, MenuGroup};
use subspace_framework::lucide::IconName;

use super::{LEVELS, Placed};
use crate::{
    Projects,
    documents::{form::Parent, write::Target},
};

/// The menu of a row. It reads what the person may do as it opens.
#[derive(Clone)]
pub(super) struct Commands {
    owner: WeakEntity<Projects>,
    scope: crate::requests::ProjectScope,
    row: Row,
}

#[derive(Clone)]
enum Row {
    Page(Box<Placed>),
    Archived(Target),
}

/// Which way a page goes past the one beside it.
#[derive(Clone, Copy)]
enum Way {
    Up,
    Down,
}

impl Commands {
    /// `None` for a person who may not change the project's pages.
    pub(super) fn of_page(this: &Projects, page: &Placed, cx: &Context<Projects>) -> Option<Self> {
        let scope = crate::requests::ProjectScope::selected(this)?;
        this.shown_project()?.can_edit_work().then(|| Self {
            owner: cx.weak_entity(),
            scope,
            row: Row::Page(Box::new(page.clone())),
        })
    }

    /// `None` unless it is archived and the person manages its home.
    pub(super) fn of_archived(
        this: &Projects,
        document: &ProjectDocument,
        cx: &Context<Projects>,
    ) -> Option<Self> {
        document.archived_at.as_ref()?;
        let home = this.known_home(document.home.as_ref()?)?;
        let target = Target {
            id: document.id.clone(),
            version: document.version?,
        };
        let scope = crate::requests::ProjectScope::selected(this)?;
        home.can_manage_settings().then(|| Self {
            owner: cx.weak_entity(),
            scope,
            row: Row::Archived(target),
        })
    }

    pub(super) fn id(&self) -> &str {
        match &self.row {
            Row::Page(page) => &page.page.id,
            Row::Archived(target) => &target.id,
        }
    }

    pub(super) fn read(&self, cx: &App) -> GroupedMenu {
        let commands = match &self.row {
            Row::Page(page) => {
                let owner = self.owner.upgrade();
                let project = owner
                    .as_ref()
                    .and_then(|this| this.read(cx).shown_project());
                project.map_or_else(Vec::new, |project| self.of_placed(page, project))
            }
            Row::Archived(target) => {
                let target = target.clone();
                vec![self.command(
                    "Unarchive",
                    IconName::ArchiveRestore,
                    move |this, window, cx| this.unarchive_document(target.clone(), window, cx),
                )]
            }
        };
        let mut menu = GroupedMenu::new();
        menu.extend(commands);
        menu
    }

    fn of_placed(&self, page: &Placed, project: &PlanningProject) -> Vec<MenuCommand> {
        let mut commands = Vec::new();
        if project.can_manage_settings() {
            let parent = Parent {
                home: crate::search::Home::Project(project.id.clone()),
                id: page.page.id.clone(),
                title: page.page.title.clone(),
            };
            let add = self.command("New child page", IconName::Plus, move |this, window, cx| {
                this.new_child_page(parent.clone(), window, cx);
            });
            commands.push(add.disabled(page.level >= LEVELS, "Five levels is the most"));
        }
        if project.can_edit_work() {
            commands.push(self.order(page, Way::Up));
            commands.push(self.order(page, Way::Down));
            let moved = page.page.clone();
            commands.push(self.command(
                "Move…",
                IconName::CornerDownRight,
                move |this, window, cx| this.ask_where_to_move(moved.clone(), window, cx),
            ));
        }
        if project.can_manage_settings() {
            let page = page.page.clone();
            commands.push(self.command(
                "Archive…",
                IconName::Archive,
                move |this, window, cx| {
                    let (target, below) = ((&page).into(), page.child_count);
                    this.confirm_archive(target, &page.title, below, window, cx);
                },
            ));
        }
        commands
    }

    fn command(
        &self,
        label: &'static str,
        icon: IconName,
        run: impl Fn(&mut Projects, &mut Window, &mut Context<Projects>) + 'static,
    ) -> MenuCommand {
        let scope = self.scope.clone();
        let owner = self.owner.clone();
        MenuCommand::new(MenuGroup::Act, label, icon, move |window, cx| {
            _ = owner.update(cx, |this, cx| {
                if scope.current(this) && this.shows_documents_list() && !this.editing_held() {
                    run(this, window, cx);
                }
            });
        })
    }

    fn order(&self, page: &Placed, way: Way) -> MenuCommand {
        let (label, icon, beside, last) = match way {
            Way::Up => ("Move up", IconName::ArrowUp, &page.before, "first"),
            Way::Down => ("Move down", IconName::ArrowDown, &page.after, "last"),
        };
        let blocked = beside.is_none();
        let page = page.clone();
        self.command(label, icon, move |this, window, cx| {
            this.reorder_page(&page, way, window, cx);
        })
        .disabled(blocked, format!("It is the {last} page here"))
    }
}

// qual:allow(coupling, oi) reason: "The Space's one write path binds a page's move to its account and project."
impl Projects {
    /// The open project, as the last read of it said.
    pub(super) fn shown_project(&self) -> Option<&PlanningProject> {
        self.known_project(self.selected.as_deref()?)
    }

    fn reorder_page(
        &mut self,
        page: &Placed,
        way: Way,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let (Some(beside), said) = (match way {
            Way::Up => (page.before.clone(), "up"),
            Way::Down => (page.after.clone(), "down"),
        }) else {
            return;
        };
        let parent = page.page.parent_id.clone();
        self.write_document(
            (&page.page).into(),
            move |client, target| {
                let place = match way {
                    Way::Up => DocumentPosition::Before(&beside),
                    Way::Down => DocumentPosition::After(&beside),
                };
                let parent = parent.as_deref();
                client.set_document_parent(&target.id, target.version, parent, Some(place))
            },
            move |page| format!("“{}” moved {said}.", page.title),
            window,
            cx,
        );
    }
}
