//! Organisation document types. Each explicit action writes to the service.
mod row;

use gpui_kit::component::Disableable as _;
use gpui_kit::component::input::InputState;
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    App, AppContext as _, Context, Entity, FontWeight, IntoElement, ParentElement as _, Render,
    Styled as _, Task, Window, div,
};
use serde_json::{Map, Value};
use subspace_api_client::{
    Client, Error,
    documents::{DocumentTypeRow, DocumentTypes, TypeChange},
    signed_in_generation,
};
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    feedback,
    fields::{self, InputRole},
    settings::{BoardSettingsEditor, SettingsEditor},
};

const TYPE_NAME_LIMIT: usize = 120;

pub(crate) fn factory(
    _: Map<String, Value>,
    enabled: bool,
    window: &mut Window,
    cx: &mut App,
) -> SettingsEditor {
    let settings = cx.new(|cx| {
        let name = cx.new(|cx| InputState::new(window, cx));
        let mut settings = Types {
            name,
            enabled,
            account: signed_in_generation(),
            list: None,
            selected: None,
            clear_name: false,
            task: None,
            error: None,
        };
        settings.load(cx);
        settings
    });
    SettingsEditor::new(settings)
}

struct Types {
    name: Entity<InputState>,
    enabled: bool,
    account: Option<u64>,
    list: Option<DocumentTypes>,
    selected: Option<DocumentTypeRow>,
    clear_name: bool,
    task: Option<Task<()>>,
    error: Option<String>,
}

// qual:allow(coupling, oi) reason: "Settings owns the catalogue request, signed-in scope and explicit write controls."
impl Types {
    fn load(&mut self, cx: &mut Context<Self>) {
        let read = cx.background_spawn(async { Client::new()?.all_document_types(true) });
        let account = self.account;
        self.task = Some(cx.spawn(async move |this, cx| {
            let result = read.await;
            _ = this.update(cx, |this, cx| {
                if signed_in_generation() == account {
                    this.task = None;
                    match result {
                        Ok(list) => {
                            this.list = Some(list);
                            this.error = None;
                        }
                        Err(Error::NotFound) => {
                            this.list = None;
                            this.error =
                                Some("Document types are unavailable on this service.".into());
                        }
                        Err(error) => {
                            this.list = None;
                            this.error = Some(error.to_string());
                        }
                    }
                    cx.notify();
                }
            });
        }));
    }

    fn follow_account(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.account != signed_in_generation() {
            self.account = signed_in_generation();
            self.list = None;
            self.selected = None;
            self.error = None;
            self.clear_name = true;
            self.load(cx);
        }
        if std::mem::take(&mut self.clear_name) {
            self.name
                .update(cx, |input, cx| input.set_value("", window, cx));
        }
    }

    fn can_write(&self) -> bool {
        self.enabled
            && self.task.is_none()
            && self.list.as_ref().is_some_and(|list| list.can_manage)
            && signed_in_generation() == self.account
    }

    fn save_name(&mut self, cx: &mut Context<Self>) {
        let name = self.name.read(cx).value().trim().to_owned();
        if name.is_empty()
            || name.encode_utf16().count() > TYPE_NAME_LIMIT
            || name.chars().any(char::is_control)
        {
            self.error = Some("Enter a name of 1 to 120 characters on one line.".into());
            cx.notify();
            return;
        }
        let change = match &self.selected {
            Some(row) => TypeChange::Rename(row.clone(), name),
            None => TypeChange::Add(name),
        };
        self.write(change, cx);
    }

    fn write(&mut self, change: TypeChange, cx: &mut Context<Self>) {
        if !self.can_write() {
            return;
        }
        let account = self.account;
        let clear_name = !matches!(change, TypeChange::SetActive(..));
        let write = cx.background_spawn(async move {
            let client = Client::new()?;
            if signed_in_generation() != account {
                return Err(Error::SignInNeeded.into());
            }
            client.change_document_type(change)
        });
        self.task = Some(cx.spawn(async move |this, cx| {
            let result = write.await;
            _ = this.update(cx, |this, cx| {
                if signed_in_generation() == account {
                    this.task = None;
                    match result {
                        Ok(_) => {
                            if clear_name {
                                this.selected = None;
                                this.clear_name = true;
                            }
                            this.load(cx);
                        }
                        Err(error) => this.error = Some(error.to_string()),
                    }
                    cx.notify();
                }
            });
        }));
        cx.notify();
    }
}

impl BoardSettingsEditor for Types {
    fn snapshot(&self, _: &App) -> Value {
        Value::Null
    }

    fn values(&self, _: &App) -> Result<Map<String, Value>, String> {
        Ok(Map::new())
    }

    fn set_enabled(&mut self, enabled: bool, cx: &mut Context<Self>) {
        self.enabled = enabled;
        cx.notify();
    }
}

impl Render for Types {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.follow_account(window, cx);
        let tokens = Tokens::current(cx);
        let refresh = action_button(
            "document-types-refresh",
            Intent::Quiet,
            None,
            "Reload types",
        )
        .disabled(self.task.is_some())
        .on_click(cx.listener(|this, _, _, cx| this.load(cx)));
        let mut page = v_flex().gap_3().child(
            h_flex()
                .justify_between()
                .child(
                    div()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child("Document types"),
                )
                .child(refresh),
        );
        if let Some(error) = &self.error {
            page = page.child(feedback::empty_line(
                &tokens,
                "document-types-error",
                error.clone(),
            ));
        }
        if self.task.is_some() && self.list.is_none() {
            return page.child(feedback::loading_line(
                &tokens,
                "document-types-loading",
                "Loading document types…",
            ));
        }
        if let Some(list) = &self.list {
            page = page.children(
                list.items
                    .iter()
                    .map(|row| row::render(row, list.can_manage, self.can_write(), cx)),
            );
            if list.can_manage {
                page = page.child(type_input(self, cx)).child(
                    div()
                        .text_color(tokens.muted)
                        .child("Document type changes save immediately."),
                );
            }
        }
        page
    }
}

fn type_input(types: &Types, cx: &Context<Types>) -> impl IntoElement {
    let label = if types.selected.is_some() {
        "Save name"
    } else {
        "Add type"
    };
    fields::form_field(
        "Name",
        fields::input(&types.name, InputRole::Configuration, "Name").disabled(!types.can_write()),
    )
    .child(
        h_flex()
            .gap_2()
            .child(
                action_button("document-type-save", Intent::Primary, None, label)
                    .disabled(!types.can_write())
                    .on_click(cx.listener(|this, _, _, cx| this.save_name(cx))),
            )
            .children(types.selected.as_ref().map(|_| {
                action_button("document-type-cancel", Intent::Quiet, None, "Cancel")
                    .disabled(!types.can_write())
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.selected = None;
                        this.error = None;
                        this.name
                            .update(cx, |input, cx| input.set_value("", window, cx));
                        cx.notify();
                    }))
            })),
    )
}
