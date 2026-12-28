use gpui_kit::component::Disableable as _;
use gpui_kit::component::input::{InputState, TextareaState};
use gpui_kit::component::select::{SearchableVec, SelectItem, SelectState};
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    App, AppContext as _, Context, Entity, Focusable as _, ParentElement as _, SharedString,
    Styled as _, Window,
};
use subspace_api_client::documents::{DocumentTypeRow, NewProjectDocument};
use subspace_framework::dashboard::{
    action::{Intent, action_button},
    anchored,
    fields::{self, InputRole},
};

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

pub(super) struct Form {
    pub(super) version: Option<u32>,
    title: Entity<InputState>,
    content: Entity<TextareaState>,
    choices: Option<Entity<SelectState<SearchableVec<Choice>>>>,
}

impl Form {
    pub(super) fn new(
        version: u32,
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
            version: Some(version),
            title,
            content,
            choices,
        }
    }

    pub(super) fn payload(&self, cx: &App) -> Result<NewProjectDocument, &'static str> {
        let title = self.title.read(cx).value().trim().to_owned();
        let content = self.content.read(cx).value().to_string();
        if title.is_empty()
            || title.encode_utf16().count() > TITLE_LIMIT
            || title.chars().any(char::is_control)
        {
            return Err("Enter a title of 1 to 200 characters on one line.");
        }
        if content.encode_utf16().count() > CONTENT_LIMIT || content.contains('\0') {
            return Err("Enter at most 65,536 characters.");
        }
        Ok(NewProjectDocument {
            title,
            content,
            version: self
                .version
                .ok_or("Reload the project before submitting this draft.")?,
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
    cx: &Context<Projects>,
) -> impl gpui_kit::IntoElement {
    let busy = projects.documents.busy();
    v_flex()
        .gap_3()
        .child(fields::form_field(
            "Title",
            fields::input(&form.title, InputRole::Configuration, "Title").disabled(busy),
        ))
        .children(
            form.choices.as_ref().map(|choices| {
                fields::form_field("Type", anchored::select(choices).disabled(busy))
            }),
        )
        .child(fields::form_field(
            "Content",
            fields::textarea(&form.content, "Markdown").disabled(busy),
        ))
        .child(
            h_flex()
                .gap_2()
                .child(
                    action_button(
                        "project-document-save",
                        Intent::Primary,
                        None,
                        "Create document",
                    )
                    .disabled(busy || projects.documents.uncertain || form.version.is_none())
                    .on_click(cx.listener(|this, _, _, cx| this.create_document(cx))),
                )
                .children(form.version.is_none().then(|| {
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
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.documents.form = None;
                            this.read_documents(false, false, cx);
                        })),
                ),
        )
}
