//! Completions for the three reference fields in the decision draft.

use std::{ops::Range, time::Duration};

use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::component::select::SelectEvent;
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    App, AppContext as _, Bounds, Context, Entity, Focusable as _, InteractiveElement as _,
    IntoElement, KeyBinding, ParentElement as _, Pixels, Render, Styled as _, Subscription, Task,
    WeakEntity, Window, actions, px,
};
use subspace_api_client::{DecisionQuery, IssueQuery, PageRequest};
use subspace_framework::dashboard::Tokens;
use subspace_framework::dashboard::anchored;
use subspace_framework::dashboard::chat_input::completion::{
    CompletionEvent, CompletionItem, CompletionList,
};
use subspace_framework::dashboard::fields::{self, InputRole};

use super::picker::Picker;
use super::{Mode, Phase};
use crate::{Decisions, load};

#[cfg(test)]
mod tests;

const CONTEXT: &str = "DecisionSuggestions";
const PENDING_CONTEXT: &str = "DecisionSuggestionsPending";
const SEARCH_DELAY: Duration = Duration::from_millis(180);
const MAX_SUGGESTIONS: usize = 6;
const MENU_GAP: f32 = 6.;

actions!(decision_suggestions, [Previous, Next, Choose, Dismiss]);

pub(super) fn bind_keys(cx: &mut App) {
    let context = Some("DecisionSuggestions > Input");
    cx.bind_keys([
        KeyBinding::new("up", Previous, context),
        KeyBinding::new("down", Next, context),
        KeyBinding::new("enter", Choose, context),
        KeyBinding::new("escape", Dismiss, context),
        KeyBinding::new(
            "escape",
            Dismiss,
            Some("DecisionSuggestionsPending > Input"),
        ),
    ]);
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    Issue,
    Tag,
    Supersedes,
}

impl Kind {
    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Issue => "Linked issues",
            Self::Tag => "Tags",
            Self::Supersedes => "Supersedes",
        }
    }

    fn hint(self) -> &'static str {
        match self {
            Self::Issue => "Search by issue title or ID",
            Self::Tag => "e.g. architecture, release",
            Self::Supersedes => "Search by accepted decision title or ID",
        }
    }

    fn fragment(self, text: &str, cursor: usize) -> Option<Fragment<'_>> {
        let before = text.get(..cursor)?;
        let after = text.get(cursor..)?;
        let (start, end) = if self == Self::Supersedes {
            (0, text.len())
        } else {
            (
                before.rfind(',').map_or(0, |at| at + 1),
                cursor + after.find(',').unwrap_or(after.len()),
            )
        };
        let (start, end) = if self == Self::Issue {
            issue_fragment_bounds(text, start, end, cursor)
        } else {
            (start, end)
        };
        let typed = &text[start..cursor.min(end)];
        let query = typed.trim();
        let start = start + typed.len() - typed.trim_start().len();
        (!query.is_empty()).then_some(Fragment {
            query,
            range: start..end,
        })
    }
}

// Skip existing IDs on either side of the query. A word inside a title
// such as "Handle UTF-8 filenames" is still part of the title search.
fn issue_fragment_bounds(
    text: &str,
    mut start: usize,
    mut end: usize,
    cursor: usize,
) -> (usize, usize) {
    let mut remaining = text[start..end].trim_start();
    while let Some((word, rest)) = remaining.split_once(char::is_whitespace) {
        let word_end = end - remaining.len() + word.len();
        if word_end >= cursor || !issue_key(word) {
            break;
        }
        remaining = rest.trim_start();
        start = (end - remaining.len()).min(cursor);
    }

    let mut remaining = text[start..end].trim_end();
    while let Some((prefix, word)) = remaining.rsplit_once(char::is_whitespace) {
        let word_start = start + remaining.len() - word.len();
        if word_start < cursor || !issue_key(word) {
            break;
        }
        remaining = prefix.trim_end();
        end = start + remaining.len();
    }
    (start, end)
}

fn issue_key(text: &str) -> bool {
    text.rsplit_once('-').is_some_and(|(project, number)| {
        !project.is_empty()
            && project
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
            && !number.is_empty()
            && number.bytes().all(|byte| byte.is_ascii_digit())
    })
}

struct Fragment<'a> {
    query: &'a str,
    range: Range<usize>,
}

#[derive(Clone)]
struct Choice {
    label: String,
    detail: String,
    value: String,
}

impl Choice {
    fn new(label: String, detail: String, value: String) -> Self {
        Self {
            label,
            detail,
            value,
        }
    }
}

struct SearchScope {
    project: String,
    lease: load::Lease,
}

struct Predecessor {
    label: String,
    id: String,
    project: String,
}

pub(super) struct Suggestions {
    kind: Kind,
    board: WeakEntity<Decisions>,
    field: Entity<InputState>,
    list: Entity<CompletionList>,
    results: Vec<Choice>,
    active_query: Option<(String, Range<usize>)>,
    selected: Option<Predecessor>,
    completed_value: String,
    task: Option<Task<()>>,
    _project_picker: Option<Subscription>,
    _subscriptions: [Subscription; 4],
}

impl Suggestions {
    pub(super) fn field(
        kind: Kind,
        initial: &str,
        window: &mut Window,
        cx: &mut Context<Decisions>,
    ) -> (Entity<InputState>, Entity<Self>) {
        let board = cx.entity().downgrade();
        let input = super::draft::input(initial, kind.hint(), window, cx);
        let field = input.clone();
        let list = cx.new(|cx| CompletionList::new(kind.label(), window, cx));
        let suggestions = cx.new(|cx: &mut Context<Self>| {
            let input = cx.subscribe_in(&field, window, |this, _, event, window, cx| {
                if matches!(event, InputEvent::Change) {
                    this.search(window, cx);
                }
            });
            let focus = field.read(cx).focus_handle(cx);
            let blur = cx.on_focus_out(&focus, window, |this, _, _, cx| this.dismiss(cx));
            let observe = cx.observe_in(&field, window, |this, _, _, cx| {
                if this.active_query.is_some() && !this.matches_query(cx) {
                    this.dismiss(cx);
                }
            });
            let accept = cx.subscribe_in(&list, window, |this, _, event, window, cx| {
                let CompletionEvent::Accept(index) = event;
                this.accept(*index, window, cx);
            });
            Self {
                kind,
                board,
                field,
                list,
                results: Vec::new(),
                active_query: None,
                selected: None,
                completed_value: String::new(),
                task: None,
                _project_picker: None,
                _subscriptions: [input, blur, observe, accept],
            }
        });
        (input, suggestions)
    }

    pub(super) fn watch_project(
        suggestions: &Entity<Self>,
        picker: &Picker,
        window: &mut Window,
        cx: &mut Context<Decisions>,
    ) {
        suggestions.update(cx, |this, cx| {
            this._project_picker =
                Some(
                    cx.subscribe_in(&picker.select, window, |this, _, event, window, cx| {
                        let SelectEvent::Confirm(project) = event;
                        this.project_changed(project.as_deref(), window, cx);
                    }),
                );
        });
    }

    pub(super) fn value(&self, project: Option<&str>, cx: &App) -> String {
        let value = self.field.read(cx).value();
        match &self.selected {
            Some(selected) if selected.label == value.as_ref() => {
                if Some(selected.project.as_str()) == project {
                    selected.id.clone()
                } else {
                    String::new()
                }
            }
            _ => value.to_string(),
        }
    }

    fn project_changed(
        &mut self,
        project: Option<&str>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.dismiss(cx);
        let Some(selected) = self
            .selected
            .take_if(|selected| Some(selected.project.as_str()) != project)
        else {
            return;
        };
        if self.field.read(cx).value().as_ref() == selected.label {
            self.field
                .update(cx, |field, cx| field.set_value("", window, cx));
        }
    }

    fn scope(&self, cx: &App) -> Option<SearchScope> {
        self.board
            .read_with(cx, |board, cx| {
                let editor = board.author.as_ref()?;
                let Mode::Draft { draft, .. } = &editor.mode else {
                    return None;
                };
                if editor.lease.moved() || !matches!(editor.phase, Phase::Ready | Phase::Failed(_))
                {
                    return None;
                }
                Some(SearchScope {
                    project: draft.project_id(cx)?,
                    lease: editor.lease.clone(),
                })
            })
            .ok()
            .flatten()
    }

    fn search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.dismiss(cx);
        let field = self.field.read(cx);
        let text = field.value();
        if self.completed_value == text.as_ref() {
            return;
        }
        let Some(fragment) = self.kind.fragment(&text, field.cursor()) else {
            return;
        };
        let query = fragment.query.to_owned();
        if self.kind == Kind::Tag {
            let choices = self
                .board
                .read_with(cx, |board, _| {
                    let Some(editor) = &board.author else {
                        return Vec::new();
                    };
                    if editor.lease.moved()
                        || !matches!(editor.phase, Phase::Ready | Phase::Failed(_))
                    {
                        return Vec::new();
                    }
                    let query = query.to_lowercase();
                    board
                        .session
                        .tags
                        .iter()
                        .filter(|tag| tag.to_lowercase().contains(&query))
                        .map(|tag| Choice::new(tag.clone(), String::new(), tag.clone()))
                        .collect()
                })
                .unwrap_or_default();
            self.show(query, choices, cx);
            return;
        }
        let Some(scope) = self.scope(cx) else {
            return;
        };
        self.start_lookup(scope, (query, fragment.range), window, cx);
    }

    fn start_lookup(
        &mut self,
        scope: SearchScope,
        asked: (String, Range<usize>),
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.active_query = Some(asked.clone());
        cx.notify();
        let kind = self.kind;
        let executor = cx.background_executor().clone();
        self.task = Some(cx.spawn_in(window, async move |this, cx| {
            executor.timer(SEARCH_DELAY).await;
            let project = scope.project.clone();
            let lease = scope.lease.clone();
            let search = asked.0.clone();
            let choices = executor
                .spawn(async move { lookup(kind, scope, search) })
                .await;
            _ = this.update_in(cx, |this, _, cx| {
                if this.active_query.as_ref() != Some(&asked) {
                    return;
                }
                if this.matches_query(cx)
                    && !lease.moved()
                    && this.scope(cx).is_some_and(|scope| scope.project == project)
                {
                    this.task = None;
                    this.show(asked.0, choices, cx);
                } else {
                    this.dismiss(cx);
                }
            });
        }));
    }

    fn show(&mut self, query: String, choices: Vec<Choice>, cx: &mut Context<Self>) {
        let field = self.field.read(cx);
        let text = field.value();
        let Some(fragment) = self.kind.fragment(&text, field.cursor()) else {
            return;
        };
        if fragment.query != query {
            return;
        }
        let before = &text[..fragment.range.start];
        let after = &text[fragment.range.end..];
        let existing = |part: &str| {
            before
                .split(',')
                .chain(after.split(','))
                .any(|value| value.trim().eq_ignore_ascii_case(part))
        };
        self.results = choices
            .into_iter()
            .filter(|choice| self.kind == Kind::Supersedes || !existing(&choice.value))
            .take(MAX_SUGGESTIONS)
            .collect();
        self.active_query = (!self.results.is_empty()).then_some((query, fragment.range));
        let items = self
            .results
            .iter()
            .map(|choice| CompletionItem::command(choice.label.clone(), "", choice.detail.clone()))
            .collect();
        self.list.update(cx, |list, cx| list.show(items, cx));
        cx.notify();
    }

    fn dismiss(&mut self, cx: &mut Context<Self>) {
        self.task = None;
        let active = self.active_query.take().is_some();
        if !self.results.is_empty() {
            self.results.clear();
            self.list.update(cx, |list, cx| list.clear(cx));
        }
        if active {
            cx.notify();
        }
    }

    fn matches_query(&self, cx: &App) -> bool {
        let field = self.field.read(cx);
        let text = field.value();
        self.kind
            .fragment(&text, field.cursor())
            .is_some_and(|fragment| {
                self.active_query.as_ref().is_some_and(|(query, range)| {
                    fragment.query == query && fragment.range == *range
                })
            })
    }

    fn accept(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        if !self.matches_query(cx) {
            self.dismiss(cx);
            return;
        }
        let Some(choice) = self.results.get(index).cloned() else {
            return;
        };
        let field = self.field.read(cx);
        let mut text = field.value().to_string();
        let Some(fragment) = self.kind.fragment(&text, field.cursor()) else {
            return;
        };
        let replacement = match self.kind {
            Kind::Supersedes => {
                let Some(scope) = self.scope(cx) else {
                    self.dismiss(cx);
                    return;
                };
                self.selected = Some(Predecessor {
                    label: choice.label.clone(),
                    id: choice.value,
                    project: scope.project,
                });
                choice.label
            }
            _ if fragment.range.end == text.len() => format!("{}, ", choice.value),
            _ => choice.value,
        };
        let range = fragment.range;
        text.replace_range(range.clone(), &replacement);
        self.completed_value = text;
        self.dismiss(cx);
        self.field.update(cx, |field, cx| {
            field.set_selected_range(range, cx);
            field.replace(replacement, window, cx);
        });
    }

    fn menu(&self, bounds: Bounds<Pixels>, tokens: &Tokens) -> impl IntoElement {
        anchored::floating_below(
            bounds,
            px(MENU_GAP),
            h_flex()
                .w(bounds.size.width)
                .bg(tokens.pane)
                .border_1()
                .border_color(tokens.line)
                .rounded(tokens.control_radius)
                .shadow_md()
                .child(self.list.clone()),
        )
    }
}

impl Render for Suggestions {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let control = fields::input(&self.field, InputRole::Configuration, self.kind.label());
        let tokens = Tokens::current(cx);
        let input = self.field.read(cx);
        let bounds = input.input_bounds();
        let active = self.active_query.is_some() && input.focus_handle(cx).is_focused(window);
        let visible = active && !self.results.is_empty();
        v_flex()
            .child(control)
            .when(active, |field| {
                field
                    .key_context(if visible { CONTEXT } else { PENDING_CONTEXT })
                    .on_action(cx.listener(|this, _: &Dismiss, _, cx| this.dismiss(cx)))
            })
            .when(visible, |field| {
                field
                    .on_action(cx.listener(|this, _: &Previous, _, cx| {
                        this.list.update(cx, |list, cx| list.step(-1, cx));
                    }))
                    .on_action(cx.listener(|this, _: &Next, _, cx| {
                        this.list.update(cx, |list, cx| list.step(1, cx));
                    }))
                    .on_action(cx.listener(|this, _: &Choose, window, cx| {
                        if let Some(index) = this.list.read(cx).active() {
                            this.accept(index, window, cx);
                        }
                    }))
                    .child(self.menu(bounds, &tokens))
            })
    }
}

fn lookup(kind: Kind, scope: SearchScope, query: String) -> Vec<Choice> {
    let Ok(client) = load::bound_client(Some(&scope.lease)) else {
        return Vec::new();
    };
    match kind {
        Kind::Issue => {
            let filters = IssueQuery::searching_project(scope.project, query, true);
            client
                .issues(&filters)
                .map(|page| {
                    page.items
                        .into_iter()
                        .map(|issue| {
                            Choice::new(
                                issue.fields.identifier.clone(),
                                issue.fields.title,
                                issue.fields.identifier,
                            )
                        })
                        .collect()
                })
                .unwrap_or_default()
        }
        Kind::Supersedes => {
            let filters = DecisionQuery::accepted_in_project(scope.project, query);
            client
                .decisions(&filters, &PageRequest::default())
                .map(|page| {
                    page.items
                        .into_iter()
                        .filter(|item| item.superseded_by_id.is_none())
                        .map(|item| {
                            Choice::new(
                                item.identifier.unwrap_or_else(|| item.id.clone()),
                                item.title,
                                item.id,
                            )
                        })
                        .collect()
                })
                .unwrap_or_default()
        }
        Kind::Tag => Vec::new(),
    }
}
