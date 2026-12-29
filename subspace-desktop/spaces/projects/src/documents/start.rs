//! What a new document starts from: no text, or a copy of a template.

use gpui_kit::component::menu::PopupMenuItem;
use gpui_kit::component::v_flex;
use gpui_kit::component::{Disableable as _, h_flex};
use gpui_kit::{
    Context, Div, InteractiveElement as _, ParentElement as _, Styled as _, TestSupportExt as _,
};
use subspace_api_client::{
    Client, Error, collect_pages,
    documents::{DocumentTemplateRow, DocumentTypeRow, TemplateHome},
};
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    feedback, fields,
};
use subspace_framework::{dashboard::anchored, lucide::IconName};

use crate::{Projects, requests::ProjectScope, search::Home};

const GONE: &str = "The template you chose is no longer offered. Choose what to start from.";

/// What the service offers for a new document in a project.
pub(super) struct Offered {
    pub(super) types: Result<Vec<DocumentTypeRow>, Error>,
    /// `None` from a service that has no templates.
    pub(super) templates: Option<Result<Vec<DocumentTemplateRow>, Error>>,
}

impl Offered {
    pub(super) fn read(client: &Client, home: &Home, known: bool) -> Self {
        let home = home.as_ref();
        let templates = match client.supports_document_templates() {
            Ok(true) => Some(collect_pages(|page| client.document_templates(home, page))),
            Err(error) if known => Some(Err(error)),
            _ => None,
        };
        Self {
            // A template can have a type that is retired since.
            types: client.all_document_types(true).map(|types| types.items),
            templates: templates.and_then(|templates| match templates {
                Err(Error::Unsupported | Error::NotFound) => None,
                Ok(mut rows) => {
                    // The project's own come before the organisation's.
                    rows.sort_by_key(|row| row.home == TemplateHome::Organisation);
                    Some(Ok(rows))
                }
                Err(error) => Some(Err(error)),
            }),
        }
    }
}

/// The choice of what to start from.
pub(super) struct Start {
    /// Where the document goes.
    home: Home,
    templates: Result<Vec<DocumentTemplateRow>, Error>,
    types: Vec<DocumentTypeRow>,
    /// The ID of the chosen template, or `None` for a blank document.
    chosen: Option<String>,
}

impl Start {
    pub(super) fn new(home: Home, offered: Offered) -> Option<Self> {
        Some(Self {
            home,
            templates: offered.templates?,
            types: offered.types.unwrap_or_default(),
            chosen: None,
        })
    }

    /// The chosen template, `None` for a blank document, or what to say when
    /// it is not there any more.
    pub(super) fn template(&self) -> Result<Option<&DocumentTemplateRow>, &'static str> {
        let Some(id) = &self.chosen else {
            return Ok(None);
        };
        let mut templates = self.templates.iter().flatten();
        templates.find(|row| row.id == *id).map(Some).ok_or(GONE)
    }

    /// The template's type, as the service has it now.
    fn kind(&self, template: &DocumentTemplateRow) -> Option<&DocumentTypeRow> {
        let id = template.document_type_id.as_ref()?;
        self.types.iter().find(|row| row.choice.id == *id)
    }

    pub(super) fn copy_type(&self, template: &DocumentTemplateRow) -> Option<String> {
        template
            .document_type_id
            .clone()
            .filter(|_| self.kind(template).is_none_or(|row| row.choice.is_active))
    }

    /// Which type the copy gets, and that it is only a copy.
    fn about(&self, template: &DocumentTemplateRow) -> String {
        let kind = self.kind(template).map(|row| &row.choice);
        let gets = match kind {
            _ if template.document_type_id.is_none() => "Type: None.".to_owned(),
            None => "It gets the template’s type.".to_owned(),
            Some(kind) if kind.is_active => format!("Type: {}.", kind.name),
            Some(kind) => format!("Type: None, as {} is retired.", kind.name),
        };
        format!("{gets} You get an ordinary copy: later changes to the template leave it alone.")
    }

    fn follow(&mut self, offered: Offered) {
        if let Ok(types) = offered.types {
            self.types = types;
        }
        // A read that fails leaves what is there to choose from.
        match offered.templates {
            Some(templates) if templates.is_ok() || self.templates.is_err() => {
                self.templates = templates;
            }
            _ => {}
        }
    }
}

// qual:allow(coupling, oi) reason: "The Space binds the read of the templates to its account and to the form on show."
impl Projects {
    /// A background capability check belongs to this form. It must not
    /// lock the editor or replace the type and text the person has chosen.
    pub(super) fn check_templates(&mut self, cx: &mut Context<Self>) {
        let Some(scope) = ProjectScope::selected(self) else {
            return;
        };
        let Some(form) = self.documents.form.as_mut() else {
            return;
        };
        if form.start.is_none() || form.checking.is_some() {
            return;
        }
        form.checking = Some(scope.spawn(
            |client, _| client.supports_document_templates(),
            |this, result, cx| {
                if let Some(form) = this.documents.form.as_mut() {
                    form.checking = None;
                    if matches!(result, Ok(false)) {
                        this.withdraw_templates();
                        cx.notify();
                    }
                }
            },
            cx,
        ));
    }

    fn withdraw_templates(&mut self) {
        if let Some(form) = self.documents.form.as_mut()
            && form
                .start
                .take()
                .is_some_and(|start| start.chosen.is_some())
        {
            form.withdrawn = true;
            self.documents.error = Some("The template is no longer available. Review the text before creating a blank document.".into());
        }
    }

    /// Reads the templates and their types again, for the form that is open.
    pub(super) fn read_start(&mut self, cx: &mut Context<Self>) {
        let start = self.documents.form.as_ref();
        let home = start
            .and_then(|form| form.start.as_ref())
            .map(|start| start.home.clone());
        let (Some(scope), Some(home)) = (ProjectScope::selected(self), home) else {
            return;
        };
        self.documents.task = Some(scope.spawn(
            move |client, _| Ok::<_, Error>(Offered::read(&client, &home, true)),
            |this, offered, cx| {
                this.documents.task = None;
                let form = this.documents.form.as_mut();
                if let (Some(form), Ok(offered)) = (form, offered) {
                    if offered.templates.is_none() {
                        this.withdraw_templates();
                    } else if let Some(start) = form.start.as_mut() {
                        start.follow(offered);
                    }
                }
                cx.notify();
            },
            cx,
        ));
        cx.notify();
    }

    fn start_from(&mut self, template: Option<String>, cx: &mut Context<Self>) {
        let form = self.documents.form.as_mut();
        if let Some(start) = form.and_then(|form| form.start.as_mut()) {
            start.chosen = template;
            if !self.documents.uncertain {
                self.documents.error = None;
            }
            cx.notify();
        }
    }
}

/// Start from: a blank document, the project's templates and the
/// organisation's.
pub(super) fn field(
    start: &Start,
    this: &Projects,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> Div {
    let busy = this.documents.busy() || this.documents.uncertain;
    let list = picker(start, busy, cx);
    let failed = start.templates.as_ref().err().map(|error| {
        let error = format!("The templates did not load. {error}");
        h_flex()
            .id("project-document-start-error")
            .test_support()
            .flex_wrap()
            .gap_2()
            .child(feedback::empty_line(
                tokens,
                "project-document-start-error",
                error,
            ))
            .child(
                action_button(
                    "project-document-start-retry",
                    Intent::Quiet,
                    None,
                    "Try again",
                )
                .disabled(busy)
                .on_click(cx.listener(|this, _, _, cx| this.read_start(cx))),
            )
    });
    let gone = start.template().err();
    let gone = gone.map(|gone| {
        feedback::empty_line(tokens, "start-gone", gone)
            .id("project-document-start-gone")
            .test_support()
    });
    let list = v_flex().gap_2().child(list).children(failed).children(gone);
    fields::form_field("Start from", list)
}

fn picker(start: &Start, busy: bool, cx: &Context<Projects>) -> impl gpui_kit::IntoElement {
    let title = match start.template() {
        Ok(Some(row)) => &row.title,
        Ok(None) => "Blank document",
        Err(_) => "Choose a template…",
    };
    let button = action_button(
        "project-document-start",
        Intent::Neutral,
        Some(IconName::ChevronDown),
        title.to_owned(),
    )
    .disabled(busy)
    .max_w_full();
    let owner = cx.weak_entity();
    let templates = start.templates.as_ref().cloned().unwrap_or_default();
    let selected = start.chosen.clone();
    anchored::dropdown_menu(button, move |mut menu, _, _| {
        let choice = |title: String, id: Option<String>| {
            let owner = owner.clone();
            PopupMenuItem::new(title)
                .checked(selected == id)
                .on_click(move |_, _, cx| {
                    _ = owner.update(cx, |this, cx| this.start_from(id.clone(), cx));
                })
        };
        menu = menu.item(choice("Blank document".into(), None));
        let mut group = None;
        for row in &templates {
            let name = match row.home {
                TemplateHome::Organisation => "Organisation",
                TemplateHome::Project { .. } => "Project",
            };
            if group != Some(name) {
                menu = menu.separator().label(name);
                group = Some(name);
            }
            menu = menu.item(choice(row.title.clone(), Some(row.id.clone())));
        }
        menu
    })
}

/// What the copy of a template gets, in place of the type and the text.
pub(super) fn about(start: &Start, tokens: &Tokens) -> Option<impl gpui_kit::IntoElement> {
    let template = start.template().ok()??;
    let about = start.about(template);
    Some(
        feedback::empty_line(tokens, "start-about", about)
            .id("project-document-start-about")
            .test_support(),
    )
}

#[cfg(test)]
mod tests;
