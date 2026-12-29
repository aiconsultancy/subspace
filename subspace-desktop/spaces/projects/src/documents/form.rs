use gpui_kit::component::Disableable as _;
use gpui_kit::component::input::{InputState, TextareaState};
use gpui_kit::component::select::{SearchableVec, SelectItem, SelectState};
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    App, AppContext as _, Context, Entity, Focusable as _, ParentElement as _, SharedString,
    Styled as _, Window,
};
use subspace_api_client::documents::DocumentTypeRow;
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    anchored, feedback,
    fields::{self, InputRole},
};

use super::start::{self, Start};
use crate::Projects;

const TITLE_LIMIT: usize = 200;
const CONTENT_LIMIT: usize = 65_536;
const MARKDOWN_MIN_ROWS: usize = 6;
const MARKDOWN_MAX_ROWS: usize = 18;

#[derive(Clone)]
pub(super) struct Choice {
    pub(super) id: String,
    pub(super) name: SharedString,
}

impl SelectItem for Choice {
    type Value = String;

    fn value(&self) -> &String {
        &self.id
    }
    fn title(&self) -> SharedString {
        self.name.clone()
    }
}

/// Where the new document goes.
#[derive(Clone)]
pub(super) enum Place {
    /// The open project as the person saw it, until a refusal says that it has
    /// changed.
    Project {
        version: u32,
        changed: bool,
    },
    Under(Parent),
}

/// The page that a new one goes under.
#[derive(Clone)]
pub(super) struct Parent {
    pub(super) home: crate::search::Home,
    pub(super) id: String,
    pub(super) title: String,
}

impl Place {
    pub(super) fn project(version: u32) -> Self {
        Self::Project {
            version,
            changed: false,
        }
    }
}

/// What the person has typed and chosen.
pub(super) struct Text {
    pub(super) template: Option<(String, Option<String>)>,
    pub(super) title: String,
    pub(super) content: String,
    pub(super) type_id: Option<String>,
}

pub(super) struct Form {
    pub(super) start: Option<Start>,
    pub(super) checking: Option<gpui_kit::Task<()>>,
    pub(super) withdrawn: bool,
    pub(super) place: Place,
    pub(super) title: Entity<InputState>,
    content: Entity<TextareaState>,
    choices: Option<Entity<SelectState<SearchableVec<Choice>>>>,
}

impl Form {
    pub(super) fn new(
        place: Place,
        types: Option<&[DocumentTypeRow]>,
        window: &mut Window,
        cx: &mut Context<Projects>,
    ) -> Self {
        let title = crate::editor::input("", "", window, cx);
        let content = cx.new(|cx| {
            let mut input = TextareaState::new(window, cx);
            input.set_auto_grow(MARKDOWN_MIN_ROWS, MARKDOWN_MAX_ROWS, cx);
            input
        });
        let choices = types.map(|types| {
            let mut choices = vec![Choice {
                id: String::new(),
                name: "No type".into(),
            }];
            choices.extend(
                types
                    .iter()
                    .filter(|row| row.choice.is_active)
                    .map(|row| Choice {
                        id: row.choice.id.clone(),
                        name: row.choice.name.clone().into(),
                    }),
            );
            cx.new(|cx| {
                let mut state = SelectState::new(SearchableVec::new(choices), None, window, cx);
                state.set_selected_value(&String::new(), window, cx);
                state
            })
        });
        title.read(cx).focus_handle(cx).focus(window, cx);
        Self {
            start: None,
            checking: None,
            withdrawn: false,
            place,
            title,
            content,
            choices,
        }
    }

    pub(super) fn parent(&self) -> Option<&Parent> {
        match &self.place {
            Place::Project { .. } => None,
            Place::Under(parent) => Some(parent),
        }
    }

    /// Goes on with the project as a read has brought it.
    pub(super) fn follow_project(&mut self, version: u32) {
        if let Place::Project { .. } = self.place {
            self.place = Place::project(version);
        }
    }

    pub(super) fn refused(&mut self) {
        if let Place::Project { changed, .. } = &mut self.place {
            *changed = true;
        }
    }

    /// Whether the project has to be read again first.
    pub(super) fn waits(&self) -> bool {
        matches!(self.place, Place::Project { changed: true, .. })
    }

    pub(super) fn text(&self, cx: &App) -> Result<Text, &'static str> {
        let title = self.title.read(cx).value().trim().to_owned();
        let content = self.content.read(cx).value().to_string();
        if title.is_empty()
            || title.encode_utf16().count() > TITLE_LIMIT
            || title.chars().any(char::is_control)
        {
            return Err("Enter a title of 1 to 200 characters on one line.");
        }
        let template = self
            .start
            .as_ref()
            .map(|start| {
                start
                    .template()
                    .map(|row| row.map(|row| (row.id.clone(), start.copy_type(row))))
            })
            .transpose()?
            .flatten();
        if template.is_none()
            && (content.encode_utf16().count() > CONTENT_LIMIT || content.contains('\0'))
        {
            return Err("Enter at most 65,536 characters.");
        }
        Ok(Text {
            template,
            title,
            content,
            type_id: self
                .choices
                .as_ref()
                .and_then(|choices| choices.read(cx).selected_value().cloned())
                .filter(|id| !id.is_empty()),
        })
    }
}

pub(super) fn render(
    form: &Form,
    projects: &Projects,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> impl gpui_kit::IntoElement {
    let busy = projects.documents.busy();
    let under = form.parent();
    let start = form.start.as_ref();
    let blank = start.is_none_or(|s| matches!(s.template(), Ok(None)));
    v_flex()
        .gap_3()
        .children(under.map(|parent| {
            let under = format!("Under “{}”", parent.title);
            feedback::empty_line(tokens, "project-document-under", under)
        }))
        .child(fields::form_field(
            "Title",
            fields::input(&form.title, InputRole::Configuration, "Title").disabled(busy),
        ))
        .children(start.map(|s| start::field(s, projects, tokens, cx)))
        .children(start.and_then(|s| start::about(s, tokens)))
        .children(
            form.choices.as_ref().filter(|_| blank).map(|choices| {
                fields::form_field("Type", anchored::select(choices).disabled(busy))
            }),
        )
        .children(blank.then(|| {
            fields::form_field(
                "Content",
                fields::textarea(&form.content, "Markdown").disabled(busy),
            )
        }))
        .child(actions(form, projects, cx))
}

fn actions(form: &Form, projects: &Projects, cx: &Context<Projects>) -> impl gpui_kit::IntoElement {
    let busy = projects.documents.busy();
    let waits = form.waits();
    let gone = form.start.as_ref().is_some_and(|s| s.template().is_err());
    h_flex()
        .gap_2()
        .child(
            action_button(
                "project-document-save",
                Intent::Primary,
                None,
                if form.withdrawn {
                    "Use blank document"
                } else {
                    "Create document"
                },
            )
            .disabled(busy || projects.documents.uncertain || waits || gone)
            .on_click(cx.listener(|this, _, _, cx| this.create_document(cx))),
        )
        .children(waits.then(|| {
            action_button(
                "project-document-reload",
                Intent::Quiet,
                None,
                "Reload project",
            )
            .disabled(busy)
            .on_click(cx.listener(|this, _, _, cx| this.read_documents(false, false, cx)))
        }))
        .child(
            action_button("project-document-cancel", Intent::Quiet, None, "Cancel")
                .disabled(busy)
                .on_click(cx.listener(|this, _, _, cx| this.cancel_form(cx))),
        )
}
