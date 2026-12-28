//! Move…: the dialog that puts a page, with the pages below it, under another
//! page of its project or at the top level.

use std::collections::HashSet;

use gpui_kit::component::{
    select::{SearchableVec, SelectState},
    v_flex,
};
use gpui_kit::{
    AnyElement, App, AppContext as _, Context, Div, Entity, FocusHandle, IntoElement as _,
    ParentElement as _, Styled as _, Subscription, Task, Window,
};
use subspace_api_client::documents::{
    CoreDocument, DocumentHomeKind, DocumentHomeRef, DocumentPage,
};
use subspace_framework::dashboard::{Tokens, action::Intent, anchored, feedback, fields};
use subspace_framework::lucide::IconName;

use super::{Branches, LEVELS, Line, Placed, lines};
use crate::{
    Projects, confirm::Confirm, documents::form::Choice, editor::Editor, requests::ProjectScope,
};

/// What an option is set in by for each level above it. An ordinary space
/// would be trimmed.
const INDENT: &str = "\u{a0}\u{a0}\u{a0}";

const TOO_DEEP: [&str; 5] = ["six", "seven", "eight", "nine", "ten"];

pub(crate) struct Move {
    page: DocumentPage,
    focus: FocusHandle,
    places: Option<Result<Places, String>>,
    task: Option<Task<()>>,
}

/// Where the page can go: every page of its project, and the top level.
struct Places {
    offered: Vec<Place>,
    select: Entity<SelectState<SearchableVec<Choice>>>,
    /// How many pages the move takes along.
    below: usize,
    _picked: Subscription,
}

struct Place {
    /// `None` for the top level.
    page: Option<Placed>,
    /// Why the page can't go there.
    problem: Option<String>,
}

impl Place {
    fn id(&self) -> &str {
        self.page.as_ref().map_or("", |placed| &placed.page.id)
    }
}

impl Move {
    #[cfg(test)]
    pub(super) fn select(&self) -> Option<Entity<SelectState<SearchableVec<Choice>>>> {
        Some(self.places.as_ref()?.as_ref().ok()?.select.clone())
    }

    /// Why the chosen place does not do.
    pub(super) fn problem(&self, cx: &App) -> Option<&str> {
        self.chosen(cx)?.problem.as_deref()
    }

    fn chosen(&self, cx: &App) -> Option<&Place> {
        let places = self.places.as_ref()?.as_ref().ok()?;
        let id = places.select.read(cx).selected_value()?;
        places.offered.iter().find(|place| place.id() == id)
    }
}

/// Every page that was read under `parent`, with its level below it.
fn below(branches: &Branches, parent: Option<&str>) -> Vec<Placed> {
    let lines = lines(branches, parent, &|page| {
        branches.contains_key(&Some(page.id.clone()))
    });
    let pages = lines.into_iter().filter_map(|line| match line {
        Line::Page(page) => Some(*page),
        Line::Unread { .. } => None,
    });
    pages.collect()
}

/// Why `moving` can't go under `target`, or to the top level without one. The
/// service checks the same.
fn problem(
    moving: &DocumentPage,
    under_it: &HashSet<&str>,
    deepest: Option<&Placed>,
    target: Option<&Placed>,
) -> Option<String> {
    let title = &moving.title;
    if target.map(|target| &target.page.id) == moving.parent_id.as_ref() {
        return Some(format!("“{title}” is already there."));
    }
    let target = target?;
    let to = &target.page;
    if to.id == moving.id {
        return Some(format!("“{title}” can’t go under itself."));
    }
    if under_it.contains(to.id.as_str()) {
        return Some(format!(
            "“{}” is below “{title}”. Choose a page outside it.",
            to.title
        ));
    }
    let (title, depth) = deepest.map_or((title, 0), |below| (&below.page.title, below.level));
    let over = (target.level + 1 + depth).checked_sub(LEVELS + 1)?;
    let levels = TOO_DEEP.get(over).unwrap_or(&"too many");
    Some(format!(
        "That would put “{title}” {levels} levels down. Five is the most."
    ))
}

// qual:allow(coupling, oi) reason: "The Space's one dialog reads where the page can go, and its one write path moves it."
impl Projects {
    pub(super) fn ask_where_to_move(
        &mut self,
        page: DocumentPage,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let focus = cx.focus_handle();
        focus.focus(window, cx);
        self.error = None;
        self.editor = Some(Editor::Move(Box::new(Move {
            page,
            focus,
            places: None,
            task: None,
        })));
        self.read_places(window, cx);
    }

    /// Reads the whole tree, as every page of it is a place to go.
    fn read_places(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(scope) = ProjectScope::selected(self) else {
            return;
        };
        let task = scope.spawn_in(
            |client, project| {
                let mut branches = Branches::new();
                for page in client.document_tree(DocumentHomeRef::Project(&project))? {
                    branches
                        .entry(page.parent_id.clone())
                        .or_default()
                        .push(page);
                }
                Ok::<_, subspace_api_client::Error>(branches)
            },
            |this, result, window, cx| {
                let Some(Editor::Move(moving)) = &mut this.editor else {
                    return;
                };
                moving.task = None;
                moving.places = Some(match result {
                    Ok(branches) => Ok(Places::new(&moving.page, &branches, window, cx)),
                    Err(error) => Err(error.to_string()),
                });
                cx.notify();
            },
            window,
            cx,
        );
        if let Some(Editor::Move(moving)) = &mut self.editor {
            moving.places = None;
            moving.task = Some(task);
        }
        cx.notify();
    }

    /// The dialog goes on with the page as it now is, once the person has read
    /// that it changed.
    pub(in crate::documents) fn move_changed(
        &mut self,
        current: &CoreDocument,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<&'static str> {
        let Some(Editor::Move(moving)) = &mut self.editor else {
            return None;
        };
        let here = current.home.as_ref().is_some_and(|home| {
            home.kind == DocumentHomeKind::Project && Some(&home.id) == self.selected.as_ref()
        });
        if !here || current.archived_at.is_some() {
            self.close_dialog(window, cx);
            return Some(
                "This page is no longer active in this project. Open it in its current home.",
            );
        }
        moving.page.version = current.version;
        moving.page.title.clone_from(&current.title);
        moving.page.parent_id.clone_from(&current.parent_id);
        self.read_places(window, cx);
        None
    }

    fn move_page(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(Editor::Move(moving)) = &self.editor else {
            return;
        };
        let place = moving.chosen(cx).filter(|place| place.problem.is_none());
        let Some(place) = place else {
            return;
        };
        let parent = place.page.as_ref().map(|parent| parent.page.id.clone());
        let to = match &place.page {
            Some(parent) => format!("under “{}”", parent.page.title),
            None => "to the top level".to_owned(),
        };
        self.write_document(
            (&moving.page).into(),
            move |client, target| {
                let parent = parent.as_deref();
                client.set_document_parent(&target.id, target.version, parent, None)
            },
            move |page| format!("“{}” moved {to}.", page.title),
            window,
            cx,
        );
    }

    /// Opens the pages above the one that the dialog moved, so that it shows.
    pub(in crate::documents) fn reveal_moved(&mut self, page: &CoreDocument) {
        if matches!(self.editor, Some(Editor::Move(_))) {
            let above = page.path.iter().map(|above| above.id.clone());
            self.open_pages.extend(above);
        }
    }
}

impl Places {
    fn new(
        moving: &DocumentPage,
        branches: &Branches,
        window: &mut Window,
        cx: &mut Context<Projects>,
    ) -> Self {
        let under_it = below(branches, Some(&moving.id));
        let deepest = under_it.iter().rev().max_by_key(|below| below.level);
        let descendants = under_it.iter().map(|row| row.page.id.as_str()).collect();
        let pages = below(branches, None)
            .into_iter()
            .filter(|row| row.page.archived_at.is_none())
            .map(Some);
        let offered: Vec<_> = std::iter::once(None)
            .chain(pages)
            .map(|page| Place {
                problem: problem(moving, &descendants, deepest, page.as_ref()),
                page,
            })
            .collect();
        let choices = offered.iter().map(|place| Choice {
            id: place.id().to_owned(),
            name: match &place.page {
                Some(Placed { page, level, .. }) => {
                    format!("{}{}", INDENT.repeat(level - 1), page.title).into()
                }
                None => "No page, the top level".into(),
            },
        });
        let choices = SearchableVec::new(choices.collect::<Vec<_>>());
        let select = cx.new(|cx| SelectState::new(choices, None, window, cx).searchable(true));
        Self {
            offered,
            _picked: cx.observe(&select, |_, _, cx| cx.notify()),
            select,
            below: under_it.len(),
        }
    }
}

pub(crate) fn render(
    this: &Projects,
    moving: &Move,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> AnyElement {
    let chosen = moving.chosen(cx);
    let body = match &moving.places {
        None => feedback::loading_line(tokens, "move-loading", "Loading the pages…"),
        Some(Err(error)) => fields::field_error(tokens, "move-error", error),
        Some(Ok(places)) => offered(
            places,
            moving.problem(cx),
            this.write_task.is_some(),
            tokens,
        ),
    };
    let confirm = Confirm {
        title: format!("Move “{}”", moving.page.title),
        body: body.into_any_element(),
        action: ("Move page", IconName::CornerDownRight, Intent::Primary),
        ready: chosen.is_some_and(|place| place.problem.is_none()),
        running: "Moving…",
        focus: &moving.focus,
    };
    confirm.render(
        this,
        tokens,
        cx.listener(|this, _, window, cx| this.move_page(window, cx)),
        cx,
    )
}

fn offered(places: &Places, problem: Option<&str>, busy: bool, tokens: &Tokens) -> Div {
    let along = match places.below {
        0 => None,
        1 => Some("The page below it moves with it.".to_owned()),
        count => Some(format!("The {count} pages below it move with it.")),
    };
    let select = anchored::select(&places.select)
        .placeholder("Choose a page")
        .disabled(busy);
    v_flex()
        .gap_3()
        .child(fields::form_field("Put it under", select))
        .children(problem.map(|problem| fields::field_error(tokens, "move-problem", problem)))
        .children(along.map(|along| feedback::empty_line(tokens, "move-along", along)))
}
